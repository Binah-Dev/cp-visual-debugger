# -*- coding: utf-8 -*-
"""
cpviz —— CP Visual Debugger 在 GDB 进程内运行的 Python 扩展。

职责：
  * 把变量转成“逻辑结构”的 JSON（复用 libstdc++ 官方 pretty printer，惰性取值，只取需要的窗口）
  * 大数组整块读内存、做统计查询
  * 执行轨迹录制（在源文件每一行的起始地址放 internal 断点，stop() 记录后返回 False，不打断程序）
  * 确定性重放：同样的断点集合，数到第 k 次命中时停下

所有命令都以 JSON 作为参数，结果包在 @@CPVIZ@@ ... @@END@@ 之间写到控制台流，由扩展侧解析。
"""
import gdb
import json
import re
import struct
import time
import itertools
import os
import sys
import ast

MARK_BEGIN = "@@CPVIZ@@"
MARK_END = "@@END@@"

CFG = {
    "count": 10,             # 窗口默认项数
    "preview": 10,           # 变量摘要里最多展示多少项
    "sentinels": {},         # 数值 -> 名称，例如 9223372036854775807 -> "LLONG_MAX"
    "maxQuery": 50,          # 区间查询单次最多返回项数
    "graphNodes": 40,        # 邻接表画图时最多取多少个点
    "gridRows": 10,
    "gridCols": 10,
    "strLimit": 200,
}

DEFAULT_SENTINELS = {
    9223372036854775807: "LLONG_MAX", -9223372036854775808: "LLONG_MIN",
    2147483647: "INT_MAX", -2147483648: "INT_MIN",
    0x3f3f3f3f: "0x3f3f3f3f", -0x3f3f3f3f: "-0x3f3f3f3f",
    0x3f3f3f3f3f3f3f3f: "0x3f3f3f3f3f3f3f3f", -0x3f3f3f3f3f3f3f3f: "-0x3f3f3f3f3f3f3f3f",
    0x7fffffff: "INT_MAX",
}
CFG["sentinels"] = dict(DEFAULT_SENTINELS)


def emit(obj):
    gdb.write(MARK_BEGIN + json.dumps(obj, ensure_ascii=True, separators=(",", ":")) + MARK_END + "\n")


class JsonCommand(gdb.Command):
    def __init__(self, name, fn):
        super(JsonCommand, self).__init__(name, gdb.COMMAND_DATA)
        self.fn = fn

    def invoke(self, arg, from_tty):
        try:
            req = json.loads(arg) if arg.strip() else {}
            emit({"ok": True, "result": self.fn(req)})
        except Exception as e:  # noqa
            emit({"ok": False, "error": "%s: %s" % (type(e).__name__, e)})


# ---------------------------------------------------------------- 类型工具

def _strip_ref(v):
    t = v.type.strip_typedefs()
    if t.code in (gdb.TYPE_CODE_REF, getattr(gdb, "TYPE_CODE_RVALUE_REF", -1)):
        v = v.referenced_value()
    return v


def _remove_arg(s, prefix):
    """删除模板实参列表中形如 ', prefix<...>' 的默认参数（处理嵌套尖括号）。"""
    key = ", " + prefix + "<"
    while True:
        i = s.find(key)
        if i < 0:
            return s
        j = i + len(key)
        depth = 1
        while j < len(s) and depth:
            if s[j] == "<":
                depth += 1
            elif s[j] == ">":
                depth -= 1
            j += 1
        s = s[:i] + s[j:]


def _drop_second_arg(s, base, container):
    # priority_queue<T, vector<T>, C> -> priority_queue<T, C>；stack<T, deque<T>> -> stack<T>
    if not s.startswith(base + "<"):
        return s
    depth = 0
    for i, ch in enumerate(s):
        if ch == "<":
            depth += 1
        elif ch == ">":
            depth -= 1
        elif ch == "," and depth == 1:
            rest = s[i + 1:].lstrip()
            if rest.startswith(container + "<"):
                d2 = 0
                j = i + 1 + (len(s[i + 1:]) - len(rest))
                k = j
                while k < len(s):
                    if s[k] == "<":
                        d2 += 1
                    elif s[k] == ">":
                        d2 -= 1
                        if d2 == 0:
                            k += 1
                            break
                    k += 1
                return s[:i] + s[k:]
            return s
    return s


def clean_name(n):
    return re.sub(r"\[abi:\w+\]", "", n or "")


def pretty_type(t):
    s = str(t)
    s = s.replace("std::__cxx11::", "std::").replace("std::__debug::", "std::").replace("std::__1::", "std::")
    s = re.sub(r"std::basic_string<char, std::char_traits<char>, std::allocator<char> ?>", "std::string", s)
    for p in ("std::allocator", "std::less", "std::hash", "std::equal_to", "std::char_traits"):
        s = _remove_arg(s, p)
    s = s.replace("std::", "")
    s = re.sub(r" >", ">", s)
    s = _drop_second_arg(s, "priority_queue", "vector")
    s = _drop_second_arg(s, "stack", "deque")
    s = _drop_second_arg(s, "queue", "deque")
    s = re.sub(r"(\w) \*", r"\1*", s)
    return s


_TEMPLATE_KIND = {
    "vector": "vector", "basic_string": "string", "array": "stdarray",
    "deque": "seq", "list": "seq", "forward_list": "seq",
    "set": "set", "multiset": "set", "unordered_set": "set", "unordered_multiset": "set",
    "map": "map", "multimap": "map", "unordered_map": "map", "unordered_multimap": "map",
    "priority_queue": "heap", "stack": "stack", "queue": "queue",
    "pair": "pair", "tuple": "tuple", "bitset": "bitset",
}
_kind_cache = {}


def kind_of(v):
    """scalar / pointer / array / vector / string / stdarray / seq / set / map / heap / stack / queue /
    pair / tuple / bitset / struct / other"""
    t = v.type.strip_typedefs().unqualified()
    c = t.code
    if c in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR, gdb.TYPE_CODE_BOOL, gdb.TYPE_CODE_FLT, gdb.TYPE_CODE_ENUM):
        return "scalar"
    if c == gdb.TYPE_CODE_PTR:
        return "pointer"
    if c == gdb.TYPE_CODE_ARRAY:
        return "array"
    if c in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION):
        key = str(t)
        k = _kind_cache.get(key)
        if k is None:
            m = re.match(r"^(?:std::)?(?:__cxx11::|__debug::|__1::)?([A-Za-z_]\w*)\s*<", key)
            k = "struct"
            if m and key.startswith("std::"):
                k = _TEMPLATE_KIND.get(m.group(1), "struct")
                if k == "vector":
                    try:
                        if str(t.template_argument(0).strip_typedefs()) == "bool":
                            k = "seq"          # vector<bool> 走 printer
                    except Exception:
                        pass
            _kind_cache[key] = k
        return k
    return "other"


def is_scalar_type(t):
    t = t.strip_typedefs()
    return t.code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR, gdb.TYPE_CODE_BOOL, gdb.TYPE_CODE_FLT, gdb.TYPE_CODE_ENUM)


# ---------------------------------------------------------------- 标量格式化

def _is_char(t):
    return t.sizeof == 1 and "char" in str(t) and "unsigned char" != str(t).strip()


def scalar_item(v):
    """返回 (显示字符串, 数值或 None, 哨兵名或 None)"""
    t = v.type.strip_typedefs()
    c = t.code
    try:
        if c == gdb.TYPE_CODE_BOOL:
            b = bool(int(v))
            return ("true" if b else "false", 1 if b else 0, None)
        if c == gdb.TYPE_CODE_FLT:
            f = float(v)
            s = repr(f) if abs(f) < 1e15 else "%.6g" % f
            if s.endswith(".0"):
                s = s[:-2] + ".0"
            return (s, f, None)
        if c == gdb.TYPE_CODE_ENUM:
            return (str(v), int(v), None)
        n = int(v)
        if _is_char(t):
            ch = chr(n & 0xFF)
            if 32 <= (n & 0xFF) < 127:
                return ("'%s'" % ch, n, None)
            return ("%d" % n, n, None)
        sen = CFG["sentinels"].get(n)
        if sen is not None and t.sizeof >= 4:
            return (("-∞" if n < 0 else "∞"), n, sen)
        return (str(n), n, None)
    except gdb.MemoryError:
        return ("<无法读取>", None, None)
    except Exception as e:  # noqa
        return ("<%s>" % e, None, None)


def pointer_str(v):
    try:
        a = int(v)
    except Exception:
        return "<无法读取>"
    if a == 0:
        return "nullptr"
    return "0x%x" % a


# ---------------------------------------------------------------- 容器访问

def _printer(v):
    try:
        return gdb.default_visualizer(v)
    except Exception:
        return None


def _deque_size(v):
    impl = v["_M_impl"]
    s, f = impl["_M_start"], impl["_M_finish"]
    elem = v.type.strip_typedefs().template_argument(0)
    sz = elem.sizeof
    buf = 512 // sz if sz < 512 else 1
    nodes = int(f["_M_node"] - s["_M_node"])
    return (nodes - 1) * buf + int(f["_M_cur"] - f["_M_first"]) + int(s["_M_last"] - s["_M_cur"])


def size_of(v, k=None):
    n = _size_of(v, k)
    if n is not None and (n < 0 or n > (1 << 40)):
        return None      # 还没构造好（声明行上）或内存已损坏
    return n


def _size_of(v, k=None):
    v = _strip_ref(v)
    k = k or kind_of(v)
    t = v.type.strip_typedefs()
    try:
        if k == "array":
            lo, hi = t.range()
            return hi - lo + 1
        if k == "vector":
            impl = v["_M_impl"]
            return int(impl["_M_finish"] - impl["_M_start"])
        if k == "stdarray":
            return size_of(v["_M_elems"], "array")
        if k == "string":
            return int(v["_M_string_length"])
        if k in ("heap", "stack", "queue"):
            return size_of(v["c"])
        if k == "bitset":
            return int(t.template_argument(0))
        if k in ("set", "map"):
            name = str(t)
            if "unordered" in name:
                return int(v["_M_h"]["_M_element_count"])
            return int(v["_M_t"]["_M_impl"]["_M_node_count"])
        if k == "seq":
            name = str(t)
            if "deque<" in name:
                return _deque_size(v)
            if "::list<" in name:
                try:
                    return int(v["_M_impl"]["_M_node"]["_M_size"])
                except Exception:
                    pass
            if "vector<bool" in name:
                impl = v["_M_impl"]
                st, fi = impl["_M_start"], impl["_M_finish"]
                bits = int(st["_M_p"].type.target().sizeof) * 8
                return int(fi["_M_p"] - st["_M_p"]) * bits + int(fi["_M_offset"]) - int(st["_M_offset"])
    except Exception:
        pass
    pp = _printer(v)
    if pp is not None:
        try:
            m = re.search(r"(\d+) (?:element|elements|bits)", str(pp.to_string()))
            if m:
                return int(m.group(1))
        except Exception:
            pass
        try:
            n = 0
            for _ in pp.children():
                n += 1
                if n > 10000000:
                    break
            return n
        except Exception:
            pass
    return None


def _children_slice(v, start, count):
    pp = _printer(v)
    if pp is None or not hasattr(pp, "children"):
        return None, None
    hint = None
    try:
        hint = pp.display_hint() if hasattr(pp, "display_hint") else None
    except Exception:
        pass
    it = pp.children()
    if hint == "map":
        it = iter(it)
        out = []
        idx = 0
        while True:
            try:
                kname, kval = next(it)
                vname, vval = next(it)
            except StopIteration:
                break
            if idx >= start:
                out.append((kval, vval))
                if len(out) >= count:
                    break
            idx += 1
        return out, "map"
    return [c[1] for c in itertools.islice(it, start, start + count)], hint


def _as_value(x):
    if isinstance(x, gdb.Value):
        return x
    # printer 可能返回 Python 原生类型
    return x


def items_of(v, start, count, k=None):
    """返回 [(名字, gdb.Value 或 python 值)] 序列；map 返回 [(key, value)] 且名字为 None。"""
    v = _strip_ref(v)
    k = k or kind_of(v)
    if count <= 0:
        return []
    if k == "array":
        n = size_of(v, k)
        end = min(n, start + count)
        return [("[%d]" % i, v[i]) for i in range(start, end)]
    if k == "stdarray":
        return items_of(v["_M_elems"], start, count, "array")
    if k == "vector":
        impl = v["_M_impl"]
        base = impl["_M_start"]
        n = int(impl["_M_finish"] - base)
        end = min(n, start + count)
        return [("[%d]" % i, (base + i).dereference()) for i in range(start, end)]
    if k in ("heap", "stack", "queue"):
        return items_of(v["c"], start, count)
    if k == "bitset":
        n = size_of(v, k)
        words = None
        try:
            words = v["_M_w"]
        except Exception:
            pass
        out = []
        for i in range(start, min(n, start + count)):
            bit = 0
            if words is not None:
                wt = words.type.strip_typedefs()
                if wt.code == gdb.TYPE_CODE_ARRAY:
                    wbits = wt.target().sizeof * 8
                    bit = (int(words[i // wbits]) >> (i % wbits)) & 1
                else:
                    bit = (int(words) >> i) & 1
            out.append(("[%d]" % i, bit))
        return out
    if k == "pair":
        return [("first", v["first"]), ("second", v["second"])]
    if k == "string":
        return []
    if k in ("struct", "tuple"):
        if k == "tuple":
            ch, _ = _children_slice(v, 0, 64)
            if ch is not None:
                return [("[%d]" % i, x) for i, x in enumerate(ch)][start:start + count]
        out = []
        t = v.type.strip_typedefs()
        for f in t.fields():
            if f.artificial or getattr(f, "is_base_class", False) and not f.name:
                continue
            name = f.name or "<base>"
            if getattr(f, "is_base_class", False):
                out.append(("<%s>" % name, v.cast(f.type)))
                continue
            try:
                if not hasattr(f, "bitpos"):  # static member
                    continue
                out.append((name, v[f]))
            except Exception:
                continue
        return out[start:start + count]
    ch, hint = _children_slice(v, start, count)
    if ch is None:
        return []
    if hint == "map":
        return [(None, kv) for kv in ch]
    return [("[%d]" % (start + i), x) for i, x in enumerate(ch)]


def nav(root, path):
    """按路径从根值走到子值。路径步骤：["i", n] 第 n 个元素；["f", name] 字段；["m", n] 第 n 个映射值；["k", n] 第 n 个键。"""
    v = root
    for step in path or []:
        v = _strip_ref(v)
        op, arg = step[0], step[1]
        if op == "i":
            it = items_of(v, int(arg), 1)
            if not it:
                raise IndexError("下标 %s 越界" % arg)
            v = it[0][1]
        elif op == "f":
            k = kind_of(v)
            if k == "pair" or k == "struct":
                try:
                    v = v[arg]
                    continue
                except Exception:
                    pass
            found = None
            for name, val in items_of(v, 0, 10000):
                if name == arg:
                    found = val
                    break
            if found is None:
                raise KeyError("没有字段 %s" % arg)
            v = found
        elif op in ("m", "k"):
            it = items_of(v, int(arg), 1, "map")
            if not it:
                raise IndexError("下标 %s 越界" % arg)
            kv = it[0][1]
            v = kv[1] if op == "m" else kv[0]
        else:
            raise ValueError("未知路径步骤 %r" % (step,))
    return v


# ---------------------------------------------------------------- 摘要与元信息

def _item_short(x, depth=0):
    """单个元素的短显示，用于摘要和窗口。"""
    if not isinstance(x, gdb.Value):
        if isinstance(x, bool):
            return "true" if x else "false"
        return str(x)
    x = _strip_ref(x)
    k = kind_of(x)
    if k == "scalar":
        return scalar_item(x)[0]
    if k == "pointer":
        return pointer_str(x)
    if k == "pair":
        if depth > 2:
            return "(…)"
        return "(%s,%s)" % (_item_short(x["first"], depth + 1), _item_short(x["second"], depth + 1))
    if k == "string":
        return _string_repr(x, 40)
    if k in ("vector", "seq", "set", "array", "stdarray", "heap", "stack", "queue", "map"):
        n = size_of(x, k)
        if depth >= 1:
            return "[%s]" % ("?" if n is None else n)
        return summary(x, 5, depth + 1)
    if k == "struct" or k == "tuple":
        if depth > 1:
            return "{…}"
        parts = []
        for name, val in items_of(x, 0, 4, k):
            parts.append("%s=%s" % (name, _item_short(val, depth + 1)) if k == "struct" else _item_short(val, depth + 1))
        return "{" + ", ".join(parts) + "}"
    try:
        return str(x)
    except Exception:
        return "?"


def _string_repr(v, limit=None):
    limit = limit or CFG["strLimit"]
    try:
        n = int(v["_M_string_length"])
        p = v["_M_dataplus"]["_M_p"]
        raw = gdb.selected_inferior().read_memory(int(p), min(n, limit)).tobytes()
        s = raw.decode("utf-8", errors="replace")
        s = s.replace("\\", "\\\\").replace("\n", "\\n").replace("\t", "\\t").replace('"', '\\"')
        return '"%s"%s' % (s, "…" if n > limit else "")
    except Exception:
        pp = _printer(v)
        if pp is not None:
            try:
                return str(pp.to_string())
            except Exception:
                pass
        return "<string>"


def summary(v, preview=None, depth=0):
    preview = CFG["preview"] if preview is None else preview
    v = _strip_ref(v)
    k = kind_of(v)
    if k == "scalar":
        return scalar_item(v)[0]
    if k == "pointer":
        return pointer_str(v)
    if k == "string":
        return _string_repr(v)
    if k == "pair":
        return _item_short(v)
    if k in ("struct", "tuple"):
        return _item_short(v, depth)
    n = size_of(v, k)
    ns = "?" if n is None else str(n)
    if k == "bitset":
        try:
            ones = sum(b for _, b in items_of(v, 0, min(n or 0, 4096), k))
            return "bitset<%s> count=%d" % (ns, ones)
        except Exception:
            return "bitset<%s>" % ns
    if k == "map":
        parts = ["%s→%s" % (_item_short(kv[0], depth + 1), _item_short(kv[1], depth + 1)) for _, kv in items_of(v, 0, min(preview, 5), k)]
        more = ", …" if n and n > len(parts) else ""
        return "size=%s {%s%s}" % (ns, ", ".join(parts), more)
    elem_simple = True
    its = items_of(v, 0, preview, k)
    parts = []
    for _, x in its:
        parts.append(_item_short(x, depth + 1))
    more = ", …" if n and n > len(parts) else ""
    body = "{%s%s}" % (", ".join(parts), more)
    if k == "array":
        et = v.type.strip_typedefs().target()
        if not is_scalar_type(et) and kind_of_type(et) not in ("pair",):
            return pretty_type(v.type)
        return body
    return "size=%s %s" % (ns, body)


def expandable(v, k=None):
    k = k or kind_of(_strip_ref(v))
    return k not in ("scalar", "pointer", "string", "other")


def meta(name, v, path_root=None):
    """变量元信息：名字、类型、种类、长度、摘要。不读大对象的全部值。"""
    v = _strip_ref(v)
    k = kind_of(v)
    tn = pretty_type(v.type)
    if "::type" in tn or "::value_type" in tn:
        tn = pretty_type(v.type.strip_typedefs())
    d = {"name": name, "type": tn, "kind": k}
    try:
        if k not in ("scalar", "pointer", "pair", "struct", "tuple", "other"):
            d["size"] = size_of(v, k)
        if k == "scalar":
            s, num, sen = scalar_item(v)
            d["value"] = s
            if sen:
                d["inf"] = sen
                d["raw"] = str(num)
        else:
            d["value"] = summary(v)
        d["expandable"] = expandable(v, k)
        if k == "array":
            et = v.type.strip_typedefs().target()
            ek = kind_of_type(et)
            d["elem"] = ek
            if ek == "array":
                d["shape"] = "grid"
            elif ek in ("vector", "seq") and _is_adj_elem(et):
                d["shape"] = "adj"
        elif k == "vector":
            et = v.type.strip_typedefs().template_argument(0)
            ek = kind_of_type(et)
            d["elem"] = ek
            if ek in ("vector", "array", "stdarray"):
                d["shape"] = "grid"
                if _is_adj_elem(et):
                    d["shape2"] = "adj"
    except Exception as e:  # noqa
        d["value"] = "<%s>" % e
        d["expandable"] = False
    return d


def kind_of_type(t):
    try:
        # 用一个零地址的“假值”只看类型
        return kind_of(gdb.Value(0).cast(t.pointer()).dereference())
    except Exception:
        return "other"


def _is_adj_elem(t):
    """元素类型是否像邻接表的一行：vector<int> / vector<pair<int,...>> / vector<Edge>"""
    try:
        t = t.strip_typedefs()
        inner = t.template_argument(0).strip_typedefs()
        if inner.code == gdb.TYPE_CODE_INT:
            return True
        if inner.code == gdb.TYPE_CODE_STRUCT:
            name = str(inner)
            if "pair<int" in name or "pair<long" in name:
                return True
            f = inner.fields()
            if f and f[0].type.strip_typedefs().code == gdb.TYPE_CODE_INT:
                return True
    except Exception:
        pass
    return False


# ---------------------------------------------------------------- 窗口（面板用）

def window(v, start=0, count=None, row=0, col=0):
    count = CFG["count"] if count is None else count
    v = _strip_ref(v)
    k = kind_of(v)
    out = {"kind": k, "type": pretty_type(v.type), "start": start}
    n = size_of(v, k) if k not in ("scalar", "pointer", "pair", "struct", "tuple") else None
    out["size"] = n
    if k == "scalar":
        s, num, sen = scalar_item(v)
        out.update({"value": s, "num": num, "inf": sen})
        return out
    if k in ("pointer",):
        out["value"] = pointer_str(v)
        return out
    if k == "string":
        out["value"] = _string_repr(v, 400)
        return out
    if k == "map":
        out["entries"] = [[_item_short(kv[0], 1), _item_short(kv[1], 1)] for _, kv in items_of(v, start, count, k)]
        return out
    if k in ("struct", "tuple", "pair"):
        out["fields"] = [[name, _item_short(val, 1)] for name, val in items_of(v, 0, 32, k)]
        return out
    its = items_of(v, start, count, k)
    cells = []
    for _, x in its:
        if isinstance(x, gdb.Value):
            xx = _strip_ref(x)
            if kind_of(xx) == "scalar":
                s, num, sen = scalar_item(xx)
                cells.append([s, num, sen] if sen else [s, num])
            else:
                cells.append([_item_short(xx, 1)])
        elif isinstance(x, bool):
            cells.append(["true" if x else "false", 1 if x else 0])
        else:
            cells.append([str(x), x if isinstance(x, (int, float)) else None])
    out["items"] = cells
    return out


def grid(v, row=0, col=0, rows=None, cols=None):
    rows = rows or CFG["gridRows"]
    cols = cols or CFG["gridCols"]
    v = _strip_ref(v)
    k = kind_of(v)
    n = size_of(v, k)
    out = {"kind": "grid", "rows": n, "row": row, "col": col, "cells": [], "rowLens": []}
    for _, r in items_of(v, row, rows, k):
        r = _strip_ref(r)
        rk = kind_of(r)
        rl = size_of(r, rk)
        out["rowLens"].append(rl)
        line = []
        for _, x in items_of(r, col, cols, rk):
            x = _strip_ref(x) if isinstance(x, gdb.Value) else x
            if isinstance(x, gdb.Value) and kind_of(x) == "scalar":
                s, num, sen = scalar_item(x)
                line.append([s, num, sen] if sen else [s, num])
            else:
                line.append([_item_short(x, 1) if isinstance(x, gdb.Value) else str(x)])
        out["cells"].append(line)
    return out


def adjacency(v, nodes=None, start=0):
    """邻接表：返回前 nodes 个点的出边 [[to, w?], ...]"""
    nodes = nodes or CFG["graphNodes"]
    v = _strip_ref(v)
    k = kind_of(v)
    rows = []
    for _, r in items_of(v, start, nodes, k):
        r = _strip_ref(r)
        rk = kind_of(r)
        es = []
        for _, x in items_of(r, 0, 64, rk):
            x = _strip_ref(x)
            xk = kind_of(x)
            try:
                if xk == "scalar":
                    es.append([int(x)])
                elif xk == "pair":
                    w = x["second"]
                    es.append([int(x["first"]), scalar_item(w)[0] if kind_of(w) == "scalar" else None])
                elif xk == "struct":
                    fs = [f for f in x.type.strip_typedefs().fields() if hasattr(f, "bitpos")]
                    to = int(x[fs[0]])
                    w = scalar_item(x[fs[1]])[0] if len(fs) > 1 and is_scalar_type(fs[1].type) else None
                    es.append([to, w])
            except Exception:
                continue
        rows.append(es)
    return {"kind": "adj", "start": start, "rows": rows, "size": size_of(v, k)}


# ---------------------------------------------------------------- 作用域

def frame_at(level):
    f = gdb.newest_frame()
    for _ in range(int(level or 0)):
        o = f.older()
        if o is None:
            break
        f = o
    return f


def frame_symbols(frame, include_shadowed=False):
    """当前帧可见的参数和局部变量（内层遮蔽外层；尚未声明到的变量不列出）。"""
    try:
        block = frame.block()
    except RuntimeError:
        return []
    line = frame.find_sal().line
    seen = set()
    out = []
    b = block
    while b is not None:
        for sym in b:
            if not (sym.is_variable or sym.is_argument):
                continue
            if (sym.name in seen and not include_shadowed) or sym.name.startswith("__"):
                continue
            if not sym.is_argument and sym.line and line and sym.line > line:
                continue
            seen.add(sym.name)
            out.append(sym)
        if b.function is not None:
            break
        b = b.superblock
    args = [s for s in out if s.is_argument]
    locs = sorted([s for s in out if not s.is_argument], key=lambda s: s.line)
    return args + locs


_globals_cache = {}


def user_globals():
    """用户源文件里定义的全局变量（main 所在的编译单元，过滤掉标准库的）。"""
    sym = gdb.lookup_global_symbol("main")
    if sym is None or sym.symtab is None:
        return []
    st = sym.symtab
    key = st.fullname()
    if key in _globals_cache:
        return _globals_cache[key]
    res = []
    seen = set()
    for blk in (st.global_block(), st.static_block()):
        for s in blk:
            if not s.is_variable or s.name in seen:
                continue
            if s.symtab is None or s.symtab.filename != st.filename:
                continue
            if s.name.startswith("_") or "::" in s.name or "<" in s.name:
                continue
            seen.add(s.name)
            res.append(s)
    res.sort(key=lambda s: s.line)
    _globals_cache[key] = res
    return res


def _sym_value(sym, frame=None):
    try:
        if sym.needs_frame:
            return sym.value(frame)
        return sym.value()
    except Exception:
        return None


# ---------------------------------------------------------------- 命令实现

def cmd_config(req):
    for k in ("count", "preview", "maxQuery", "graphNodes", "gridRows", "gridCols", "strLimit"):
        if k in req:
            CFG[k] = int(req[k])
    if "sentinels" in req:
        sen = {}
        for s in req["sentinels"]:
            try:
                name = str(s).strip()
                val = int(_SENTINEL_NAMES.get(name, name), 0)
                sen[val] = name
                if val > 0:
                    sen[-val] = "-" + name
            except Exception:
                pass
        CFG["sentinels"] = sen
    loaded = []
    for d in req.get("printerDirs", []):
        if d and os.path.isdir(d) and d not in sys.path:
            sys.path.insert(0, d)
    try:
        has = any(getattr(p, "name", "") in ("libstdc++-v6",) for p in gdb.pretty_printers)
        if not has:
            from libstdcxx.v6.printers import register_libstdcxx_printers
            register_libstdcxx_printers(None)
            loaded.append("printers")
        else:
            loaded.append("printers(已加载)")
    except Exception as e:  # noqa
        loaded.append("printers 失败: %s" % e)
    try:
        from libstdcxx.v6.xmethods import register_libstdcxx_xmethods
        if not getattr(gdb, "_cpviz_xm", False):
            register_libstdcxx_xmethods(None)
            gdb._cpviz_xm = True
        loaded.append("xmethods")
    except Exception as e:  # noqa
        loaded.append("xmethods 失败: %s" % e)
    return {"loaded": loaded, "python": sys.version.split()[0]}


_SENTINEL_NAMES = {
    "LLONG_MAX": "9223372036854775807", "INT_MAX": "2147483647",
    "LLONG_MIN": "-9223372036854775808", "INT_MIN": "-2147483648",
}


def cmd_snapshot(req):
    level = req.get("frame", 0)
    want_globals = req.get("globals", True)
    f = frame_at(level)
    sal = f.find_sal()
    res = {"frame": {"func": f.name(), "line": sal.line,
                     "file": os.path.basename(sal.symtab.filename) if sal.symtab else None},
           "locals": [], "globals": []}
    for sym in frame_symbols(f):
        v = _sym_value(sym, f)
        if v is None:
            continue
        m = meta(clean_name(sym.name), v)
        if sym.is_argument:
            m["arg"] = True
        res["locals"].append(m)
    if want_globals:
        for sym in user_globals():
            v = _sym_value(sym, f)
            if v is None:
                continue
            m = meta(clean_name(sym.name), v)
            if sym.type.const() == sym.type or "const" in str(sym.type):
                m["const"] = True
            res["globals"].append(m)
    return res


def _resolve_root(req):
    f = frame_at(req.get("frame", 0))
    f.select()
    root = req["root"]
    scope = req.get("scope")
    v = None
    if scope == "global":
        for s in user_globals():
            if clean_name(s.name) == root:
                v = _sym_value(s, f)
                break
    elif scope == "local":
        for s in frame_symbols(f):
            if s.name == root:
                v = _sym_value(s, f)
                break
    if v is None:
        v = resolve_expr(root)
    return nav(v, req.get("path", []))


def cmd_children(req):
    v = _strip_ref(_resolve_root(req))
    k = kind_of(v)
    start = int(req.get("start", 0))
    count = int(req.get("count", CFG["count"]))
    out = []
    if k == "map":
        for i, (_, kv) in enumerate(items_of(v, start, count, k)):
            key, val = kv
            m = meta("[%s]" % _item_short(key, 1), val) if isinstance(val, gdb.Value) else {"name": "[%s]" % _item_short(key, 1), "value": str(val), "kind": "scalar", "expandable": False}
            m["step"] = ["m", start + i]
            out.append(m)
    else:
        for i, (name, x) in enumerate(items_of(v, start, count, k)):
            if isinstance(x, gdb.Value):
                m = meta(name, x)
            else:
                m = {"name": name, "value": str(x), "kind": "scalar", "expandable": False, "type": ""}
            if k in ("pair", "struct") and not name.startswith("["):
                m["step"] = ["f", name]
            else:
                m["step"] = ["i", start + i]
            out.append(m)
    return {"kind": k, "size": size_of(v, k) if k not in ("pair", "struct", "tuple") else None, "children": out}


def cmd_window(req):
    v = _resolve_root(req)
    mode = req.get("mode", "list")
    if mode == "grid":
        return grid(v, int(req.get("row", 0)), int(req.get("col", 0)), req.get("rows"), req.get("cols"))
    if mode == "adj":
        return adjacency(v, req.get("nodes"), int(req.get("start", 0)))
    return window(v, int(req.get("start", 0)), req.get("count"))


def cmd_panel(req):
    """面板一次性快照：每个变量的窗口数据（数组/容器前 count 项，二维取 10×10，邻接表取前若干点）。"""
    level = req.get("frame", 0)
    f = frame_at(level)
    f.select()
    sal = f.find_sal()
    count = int(req.get("count", CFG["count"]))
    offsets = req.get("offsets", {})   # name -> start / [row, col]
    shapes = req.get("shapes", {})     # name -> "list" | "grid" | "adj"
    res = {"frame": {"func": f.name(), "line": sal.line,
                     "file": os.path.basename(sal.symtab.filename) if sal.symtab else None},
           "vars": []}

    def one(scope, sym):
        v = _sym_value(sym, f)
        if v is None:
            return
        m = meta(clean_name(sym.name), v)
        m["scope"] = scope
        if scope == "local" and sym.is_argument:
            m["arg"] = True
        k = m["kind"]
        key = scope + ":" + clean_name(sym.name)
        shape = shapes.get(key) or m.get("shape") or "list"
        try:
            if k not in ("scalar", "pointer"):
                can_grid = m.get("shape") == "grid"
                can_adj = m.get("shape") == "adj" or m.get("shape2") == "adj"
                if shape == "grid" and can_grid:
                    off = offsets.get(key) or [0, 0]
                    m["view"] = grid(v, int(off[0]), int(off[1]))
                elif shape == "adj" and can_adj:
                    m["view"] = adjacency(v, None, int(offsets.get(key) or 0) if not isinstance(offsets.get(key), list) else 0)
                else:
                    off = offsets.get(key) or 0
                    if isinstance(off, list):
                        off = off[0]
                    m["view"] = window(v, int(off), count)
                m["viewShape"] = m["view"]["kind"] if m["view"]["kind"] in ("grid", "adj") else "list"
        except Exception as e:  # noqa
            m["viewError"] = str(e)
        res["vars"].append(m)

    for sym in frame_symbols(f):
        one("local", sym)
    for sym in user_globals():
        one("global", sym)
    return res


# ---------------------------------------------------------------- 表达式与查询

_IDX_RE = re.compile(r"^\s*([A-Za-z_]\w*)\s*")


def _split_postfix(expr):
    """把 a[i][j].first 拆成 ('a', [('[', 'i'), ('[', 'j'), ('.', 'first')])；失败返回 None"""
    m = _IDX_RE.match(expr)
    if not m:
        return None
    base = m.group(1)
    rest = expr[m.end():]
    ops = []
    i = 0
    while i < len(rest):
        c = rest[i]
        if c.isspace():
            i += 1
            continue
        if c == "[":
            depth = 1
            j = i + 1
            while j < len(rest) and depth:
                if rest[j] == "[":
                    depth += 1
                elif rest[j] == "]":
                    depth -= 1
                j += 1
            if depth:
                return None
            ops.append(("[", rest[i + 1:j - 1]))
            i = j
        elif c == ".":
            m2 = re.match(r"\.\s*([A-Za-z_]\w*)", rest[i:])
            if not m2:
                return None
            ops.append((".", m2.group(1)))
            i += m2.end()
        else:
            return None
    return base, ops


def _int_of(expr):
    expr = expr.strip()
    if re.match(r"^-?\d+$", expr):
        return int(expr)
    return int(_strip_ref(resolve_expr(expr)))


def resolve_expr(expr):
    """先让 GDB 直接求值（有 xmethods 时 v[i]、v.size() 也能用）；失败再用路径导航兜底。"""
    expr = expr.strip()
    try:
        return gdb.parse_and_eval(expr)
    except gdb.error as first:
        sp = _split_postfix(expr)
        if not sp:
            raise
        base, ops = sp
        try:
            v = gdb.parse_and_eval(base)
        except gdb.error:
            raise first
        for op, arg in ops:
            v = _strip_ref(v)
            if op == "[":
                k = kind_of(v)
                if k == "map":
                    key = _int_of(arg) if re.match(r"^-?\d+$", arg.strip()) else None
                    hit = None
                    want = arg.strip()
                    for _, kv in items_of(v, 0, 1 << 30, "map"):
                        ks = _item_short(kv[0], 1)
                        if ks == want or (key is not None and ks == str(key)):
                            hit = kv[1]
                            break
                    if hit is None:
                        raise KeyError("map 中没有键 %s" % want)
                    v = hit
                else:
                    v = nav(v, [["i", _int_of(arg)]])
            else:
                v = nav(v, [["f", arg]])
        return v


def _numbers(v, start=0, end=None):
    """把数组/容器 [start, end) 的元素取成 Python 数字列表；连续存储的基本类型整块读内存。"""
    v = _strip_ref(v)
    k = kind_of(v)
    n = size_of(v, k) or 0
    end = n if end is None else min(end, n)
    if end <= start:
        return []
    et = None
    base_addr = None
    if k == "array":
        et = v.type.strip_typedefs().target().strip_typedefs()
        base_addr = int(v[0].address)
    elif k == "vector":
        et = v.type.strip_typedefs().template_argument(0).strip_typedefs()
        base_addr = int(v["_M_impl"]["_M_start"])
    elif k == "stdarray":
        return _numbers(v["_M_elems"], start, end)
    elif k in ("heap", "stack", "queue"):
        return _numbers(v["c"], start, end)
    if et is not None and is_scalar_type(et):
        fmt = _struct_fmt(et)
        if fmt:
            cnt = end - start
            raw = gdb.selected_inferior().read_memory(base_addr + start * et.sizeof, cnt * et.sizeof)
            return list(struct.unpack("<%d%s" % (cnt, fmt), raw.tobytes()))
    out = []
    for _, x in items_of(v, start, end - start, k):
        if isinstance(x, gdb.Value):
            x = _strip_ref(x)
            out.append(float(x) if x.type.strip_typedefs().code == gdb.TYPE_CODE_FLT else int(x))
        else:
            out.append(x)
    return out


def _struct_fmt(t):
    c = t.code
    s = t.sizeof
    if c == gdb.TYPE_CODE_FLT:
        return {4: "f", 8: "d"}.get(s)
    if c == gdb.TYPE_CODE_BOOL:
        return "?" if s == 1 else None
    signed = not str(t).startswith("unsigned") and str(t) not in ("bool", "char16_t", "char32_t")
    try:
        signed = signed and not t.is_unsigned if hasattr(t, "is_unsigned") else signed
    except Exception:
        pass
    m = {1: "b", 2: "h", 4: "i", 8: "q"}.get(s)
    if m is None:
        return None
    return m if signed else m.upper()


_RANGE_RE = re.compile(r"^(.*)\[\s*([^\[\]]+?)\s*\.\.\s*([^\[\]]+?)\s*\]\s*$")
_CMP = {"==": lambda a, b: a == b, "!=": lambda a, b: a != b, "<": lambda a, b: a < b,
        "<=": lambda a, b: a <= b, ">": lambda a, b: a > b, ">=": lambda a, b: a >= b}


def _range_target(text):
    """'a[l..r]' -> (value, l, r+1)；'a' -> (value, 0, size)"""
    m = _RANGE_RE.match(text.strip())
    if m:
        v = resolve_expr(m.group(1))
        lo, hi = _int_of(m.group(2)), _int_of(m.group(3))
        return v, lo, hi + 1
    v = resolve_expr(text)
    return v, 0, size_of(v)


def _rhs_value(text):
    text = text.strip()
    if text.upper() in ("INF", "∞"):
        return "INF"
    if re.match(r"^-?\d+$", text):
        return int(text)
    if re.match(r"^-?\d*\.\d+(e-?\d+)?$", text):
        return float(text)
    v = _strip_ref(resolve_expr(text))
    return float(v) if v.type.strip_typedefs().code == gdb.TYPE_CODE_FLT else int(v)


def _cmp_pred(op, rhs):
    if rhs == "INF":
        sen = CFG["sentinels"]
        if op == "==":
            return lambda x: x in sen
        if op == "!=":
            return lambda x: x not in sen
        raise ValueError("INF 只能和 == 或 != 一起用")
    f = _CMP[op]
    return lambda x: f(x, rhs)


def cmd_eval(req):
    f = frame_at(req.get("frame", 0))
    f.select()
    e = req["expr"].strip()
    limit = CFG["maxQuery"]

    m = re.match(r"^(count|sum|max|min)\s*\((.*)\)\s*$", e)
    if m:
        fn, inner = m.group(1), m.group(2)
        pred = None
        mc = re.match(r"^(.*?)\s*(==|!=|<=|>=|<|>)\s*(.+)$", inner) if fn == "count" else None
        target = inner
        if mc:
            target = mc.group(1)
            pred = _cmp_pred(mc.group(2), _rhs_value(mc.group(3)))
        v, lo, hi = _range_target(target)
        nums = _numbers(v, lo, hi)
        if fn == "count":
            c = sum(1 for x in nums if pred(x)) if pred else len(nums)
            return {"text": "%d" % c, "kind": "scalar"}
        if not nums:
            return {"text": "区间为空", "kind": "scalar"}
        if fn == "sum":
            return {"text": str(sum(nums)), "kind": "scalar"}
        best = max(range(len(nums)), key=lambda i: nums[i]) if fn == "max" else min(range(len(nums)), key=lambda i: nums[i])
        val = nums[best]
        shown = ("∞" if val > 0 else "-∞") if val in CFG["sentinels"] else str(val)
        return {"text": "%s（下标 %d）" % (shown, lo + best), "kind": "scalar"}

    m = re.match(r"^find\s*\((.+),\s*([^,]+)\)\s*$", e)
    if m:
        v, lo, hi = _range_target(m.group(1))
        want = _rhs_value(m.group(2))
        pred = _cmp_pred("==", want)
        nums = _numbers(v, lo, hi)
        for i, x in enumerate(nums):
            if pred(x):
                return {"text": "下标 %d" % (lo + i), "kind": "scalar"}
        return {"text": "没有找到", "kind": "scalar"}

    m = _RANGE_RE.match(e)
    if m:
        v = _strip_ref(resolve_expr(m.group(1)))
        lo, hi = _int_of(m.group(2)), _int_of(m.group(3))
        if hi < lo:
            raise ValueError("区间右端小于左端")
        if hi - lo + 1 > limit:
            raise ValueError("一次最多查看 %d 项，请分段查询，或用 count / max / min 统计" % limit)
        n = size_of(v)
        if n is not None and (lo < 0 or hi >= n):
            raise IndexError("区间 [%d..%d] 越界：只有 %d 项（0..%d）" % (lo, hi, n, n - 1))
        its = items_of(v, lo, hi - lo + 1)
        parts = ["[%d]=%s" % (lo + i, _item_short(x, 1) if isinstance(x, gdb.Value) else x) for i, (_, x) in enumerate(its)]
        return {"text": "  ".join(parts), "kind": "list"}

    m = re.match(r"^(.*)\.(size|empty|top|front|back)\s*\(\s*\)\s*$", e)
    if m:
        v = _strip_ref(resolve_expr(m.group(1)))
        k = kind_of(v)
        n = size_of(v, k)
        op = m.group(2)
        if op == "size":
            return {"text": str(n), "kind": "scalar"}
        if op == "empty":
            return {"text": "true" if not n else "false", "kind": "scalar"}
        if not n:
            raise ValueError("容器为空，%s() 没有意义" % op)
        if op == "top" and k == "stack" or op == "back":
            x = items_of(v, n - 1, 1, k)[0][1]
        else:
            x = items_of(v, 0, 1, k)[0][1]
        return _value_result(x, e)

    v = resolve_expr(e)
    return _value_result(v, e)


def _value_result(v, expr):
    if not isinstance(v, gdb.Value):
        return {"text": str(v), "kind": "scalar"}
    v = _strip_ref(v)
    m = meta(expr, v)
    m["text"] = m.get("value", "")
    # 数组越界提示：表达式形如 a[k] 且 a 是定长数组
    return m


def cmd_set_variable(req):
    """Assign the exact symbol selected in the variables pane, even when shadowed."""
    f = frame_at(req.get("frame", 0))
    f.select()
    scope = req.get("scope")
    if scope not in ("local", "global"):
        raise ValueError("变量作用域无效")
    symbols = frame_symbols(f) if scope == "local" else user_globals()
    sym = next((s for s in symbols if clean_name(s.name) == req["name"]), None)
    if sym is None:
        raise KeyError("当前作用域没有变量 %s" % req["name"])
    value = _strip_ref(sym.value(f) if scope == "local" else sym.value())
    if value.address is None:
        raise ValueError("这个变量没有可写地址")
    target = "cpviz_assignment_target"
    gdb.set_convenience_variable(target, value.address)
    try:
        gdb.execute("set variable *$%s = (%s)" % (target, req["value"]), to_string=True)
    finally:
        gdb.set_convenience_variable(target, None)
    return _value_result(sym.value(f) if scope == "local" else sym.value(), req["name"])


def _sample_symbol(name, frame):
    """Automatic sampling must never ask GDB to evaluate C++ expressions."""
    global_only = name.startswith("::")
    name = name[2:] if global_only else name
    symbols = [] if global_only else frame_symbols(frame)
    symbols = symbols + user_globals()
    sym = next((s for s in symbols if clean_name(s.name) == name), None)
    if sym is None:
        raise KeyError(name)
    return _strip_ref(sym.value(frame))


def _sample_index(value, index):
    value = _strip_ref(value)
    kind = kind_of(value)
    # Access storage directly. In particular, never invoke a user operator[].
    if kind not in ("array", "vector", "stdarray", "seq", "string", "pointer"):
        raise ValueError("不支持自动读取这个下标类型")
    if kind == "seq" and not re.search(r"(?:deque|vector)<", str(value.type)):
        raise ValueError("这个容器不支持下标")
    n = size_of(value, kind)
    if index < 0 or (n is not None and index >= n):
        raise IndexError(index)
    if kind == "pointer":
        return (value + index).dereference()
    if kind == "string":
        return (value["_M_dataplus"]["_M_p"] + index).dereference()
    return nav(value, [["i", index]])


def _sample_int(expr, frame):
    """Small integer-expression interpreter; calls, assignments and ++/-- are rejected."""
    if "++" in expr or "--" in expr:
        raise ValueError("自动采样不执行自增或自减")
    tree = ast.parse(expr.strip(), mode="eval")
    if sum(1 for _ in ast.walk(tree)) > 128:
        raise ValueError("下标表达式过长")

    def integer(value):
        if isinstance(value, gdb.Value):
            value = _strip_ref(value)
            if value.type.strip_typedefs().code not in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR,
                                                        gdb.TYPE_CODE_BOOL, gdb.TYPE_CODE_ENUM):
                raise ValueError("下标必须是整数")
        if not isinstance(value, (gdb.Value, int)):
            raise ValueError("下标必须是整数")
        return int(value)

    def visit(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, int):
            return node.value
        if isinstance(node, ast.Name):
            return _sample_symbol(node.id, frame)
        if isinstance(node, ast.Attribute):
            return _strip_ref(visit(node.value))[node.attr]
        if isinstance(node, ast.Subscript):
            return _sample_index(visit(node.value), integer(visit(node.slice)))
        if isinstance(node, ast.UnaryOp):
            a = integer(visit(node.operand))
            if isinstance(node.op, ast.UAdd):
                return a
            if isinstance(node.op, ast.USub):
                return -a
            if isinstance(node.op, ast.Invert):
                return ~a
        if isinstance(node, ast.BinOp):
            a, b = integer(visit(node.left)), integer(visit(node.right))
            op = node.op
            if isinstance(op, ast.Add):
                return a + b
            if isinstance(op, ast.Sub):
                return a - b
            if isinstance(op, ast.Mult):
                return a * b
            if isinstance(op, (ast.Div, ast.Mod)):
                q = (abs(a) // abs(b)) * (-1 if (a < 0) != (b < 0) else 1)
                return q if isinstance(op, ast.Div) else a - q * b
            if isinstance(op, (ast.LShift, ast.RShift)) and 0 <= b < 128:
                return a << b if isinstance(op, ast.LShift) else a >> b
            if isinstance(op, ast.BitAnd):
                return a & b
            if isinstance(op, ast.BitOr):
                return a | b
            if isinstance(op, ast.BitXor):
                return a ^ b
        raise ValueError("自动采样只支持无副作用的整数表达式")

    return integer(visit(tree.body))


# ---------------------------------------------------------------- 轨迹录制与重放

class TraceBP(gdb.Breakpoint):
    def __init__(self, spec, tracer, line, entry):
        super(TraceBP, self).__init__(spec, gdb.BP_BREAKPOINT, internal=True)
        self.silent = True
        self.tracer = tracer
        self.cp_line = line
        self.cp_entry = entry

    def stop(self):
        try:
            return self.tracer.hit(self)
        except Exception as e:  # noqa
            try:
                self.tracer.errors += 1
                if self.tracer.errors < 5:
                    self.tracer.last_error = str(e)
            except Exception:
                pass
            return False


class Tracer(object):
    def __init__(self, req):
        self.mode = req.get("mode", "record")
        self.target = int(req.get("target", -1))
        self.max_steps = int(req.get("maxSteps", 50000))
        self.max_seconds = float(req.get("maxSeconds", 10))
        self.out_path = req.get("out")
        self.subs = {}
        for line, lst in (req.get("subs") or {}).items():
            self.subs[int(line)] = [(b, idx) for b, idx in lst]
        self.count = 0
        self.errors = 0
        self.last_error = None
        self.bps = []
        self.fh = None
        self.t0 = None
        self.done = False
        self.truncated = False
        self.reason = None
        self.frame_last = {}      # (fn, depth) -> {name: 最近一次的值}
        self.frame_names = {}     # (fn, depth) -> 当前可见的变量名列表
        self.frame_ids = {}       # (fn, depth) -> unique invocation id
        self.next_frame_id = 0
        self.binding_last = {}
        self.local_lifetimes = {}
        self.next_local_id = 0
        self.pending = {}         # (fn, depth) -> 上一行涉及的下标位置
        self.glast = {}
        self.ilast = {}
        self.szlast = {}
        self.indexed_children = {}
        self.rawlast = {}
        self.gscalars = []
        self.gcontainers = []
        self.buf = []

    # 安装断点：源文件行表中每一段“新行”的起始地址
    def install(self):
        sym = gdb.lookup_global_symbol("main")
        if sym is None or sym.symtab is None:
            raise RuntimeError("找不到 main 的调试信息，请用 -g 编译")
        st = sym.symtab
        lt = st.linetable()
        entries = []
        for e in lt:
            if e.line and e.line > 0:
                if hasattr(e, "is_stmt") and not e.is_stmt:
                    continue
                entries.append((int(e.pc), int(e.line)))
        entries.sort()
        func_entries = set()
        for blk in (st.global_block(), st.static_block()):
            for s in blk:
                if s.is_function and s.symtab is not None and s.symtab.filename == st.filename:
                    try:
                        func_entries.add(int(s.value().address))
                    except Exception:
                        pass
        chosen = []
        prev = None
        seen_pc = set()
        fn_ok = {}
        for pc, line in entries:
            try:
                blk = gdb.block_for_pc(pc)
                fsym = blk.function if blk is not None else None
                while blk is not None and fsym is None:
                    blk = blk.superblock
                    fsym = blk.function if blk is not None else None
                fname = fsym.name if fsym is not None else ""
            except Exception:
                fname = ""
            if fname not in fn_ok:
                fn_ok[fname] = bool(fname) and not fname.startswith("_") and "__static_initialization" not in fname
            if not fn_ok[fname]:
                prev = None
                continue
            if line == prev or pc in seen_pc:
                prev = line
                continue
            chosen.append((pc, line))
            seen_pc.add(pc)
            prev = line
        for pc, line in chosen:
            bp = TraceBP("*0x%x" % pc, self, line, pc in func_entries)
            self.bps.append(bp)
        if self.mode == "record":
            for s in user_globals():
                try:
                    v = s.value()
                except Exception:
                    continue
                k = kind_of(_strip_ref(v))
                if k == "scalar":
                    if "const" in str(s.type):
                        continue
                    self.gscalars.append(s)
                elif k in ("vector", "seq", "set", "map", "heap", "stack", "queue", "string"):
                    self.gcontainers.append(s)
            if self.out_path:
                self.fh = open(self.out_path, "w")
        self.t0 = time.time()
        gdb.events.exited.connect(self._on_exit)
        return {"breakpoints": len(self.bps), "file": st.filename}

    def clear(self):
        for bp in self.bps:
            try:
                bp.delete()
            except Exception:
                pass
        self.bps = []
        try:
            gdb.events.exited.disconnect(self._on_exit)
        except Exception:
            pass
        self.finish()

    def _on_exit(self, ev):
        code = getattr(ev, "exit_code", None)
        self.reason = "exit" if self.reason is None else self.reason
        self.finish(exit_code=code)

    def finish(self, exit_code=None):
        if self.fh:
            self.flush()
            self.fh.write(json.dumps({"end": True, "steps": self.count if self.mode == "record" else None,
                                      "truncated": self.truncated, "reason": self.reason,
                                      "exitCode": exit_code, "errors": self.errors,
                                      "lastError": self.last_error,
                                      "seconds": round(time.time() - self.t0, 3) if self.t0 else None}) + "\n")
            self.fh.close()
            self.fh = None

    def flush(self):
        if self.fh and self.buf:
            self.fh.write("\n".join(self.buf) + "\n")
            self.buf = []

    def hit(self, bp):
        idx = self.count
        self.count += 1
        if self.mode == "replay":
            if idx >= self.target:
                self.done = True
                return True
            return False
        if idx >= self.max_steps:
            self.truncated = True
            self.reason = "maxSteps"
            self.count -= 1
            self.flush()
            return True
        if (idx & 63) == 0 and time.time() - self.t0 > self.max_seconds:
            self.truncated = True
            self.reason = "maxSeconds"
            self.count -= 1
            self.flush()
            return True
        rec = self.capture(bp, idx)
        self.buf.append(json.dumps(rec, ensure_ascii=True, separators=(",", ":")))
        if len(self.buf) >= 512:
            self.flush()
        return False

    def _binding_id(self, base, bindings):
        global_only = base.startswith("::")
        root = base.lstrip(":").split(".")[0]
        return (None if global_only else bindings["l"].get(root)) or bindings["g"].get(root)

    def _bindings(self, frame, frame_id, entry):
        result = {"l": {}, "g": {}}
        previous = self.local_lifetimes.get(frame_id, {})
        current = {}
        for sym in user_globals():
            name = clean_name(sym.name)
            result["g"][name] = "g:%s:%s" % (sym.line, name)
        if not entry:
            def signature_of(sym):
                name = clean_name(sym.name)
                try:
                    address = str(sym.value(frame).address)
                except Exception:
                    address = "?"
                return (sym.line, name, address)

            visible = {signature_of(sym) for sym in frame_symbols(frame)}
            for sym in frame_symbols(frame, include_shadowed=True):
                signature = signature_of(sym)
                identity = previous.get(signature)
                if identity is None:
                    identity = "l:%s:%s" % (frame_id, self.next_local_id)
                    self.next_local_id += 1
                current[signature] = identity
                if signature in visible:
                    result["l"][signature[1]] = identity
        self.local_lifetimes[frame_id] = current
        return result

    def _invalidate_extent(self, prefix, size, changes):
        """Invalidate removed cells permanently; growing again must not revive old samples."""
        previous = self.szlast.get(prefix)
        self.szlast[prefix] = size
        if previous == size or (previous is not None and size > previous):
            return
        for index, keys in self.indexed_children.get(prefix, {}).items():
            if index < size:
                continue
            for key in keys:
                if key in self.ilast:
                    self.ilast.pop(key)
                    changes[key] = None

    def _remember_index(self, key):
        for match in re.finditer(r"\[(-?\d+)\]", key):
            children = self.indexed_children.setdefault(key[:match.start()], {})
            children.setdefault(int(match.group(1)), set()).add(key)

    def _remember_number(self, key, value, changes):
        raw = str(int(value))
        if self.rawlast.get(key) != raw:
            self.rawlast[key] = raw
            changes[key] = raw

    def _sub_keys(self, line, frame, bindings):
        """计算这一行里 名字[表达式] 的具体下标，返回 [(key, base, [k...])]"""
        out = []
        for base, idx_exprs in self.subs.get(line, ()):
            try:
                identity = self._binding_id(base, bindings)
                if identity is None:
                    continue
                ks = [_sample_int(ie, frame) for ie in idx_exprs]
            except Exception:
                continue
            key = identity + "|" + base.lstrip(":") + "".join("[%d]" % k for k in ks)
            out.append((key, base, ks, identity))
        return out

    def _read_keys(self, keys, ix, frame, bindings, raw_changes):
        for key, base, ks, identity in keys:
            try:
                if self._binding_id(base, bindings) != identity:
                    continue
                parts = base.split(".")
                v = _sample_symbol(parts[0], frame)
                for field in parts[1:]:
                    v = _strip_ref(v)[field]
                for k in ks:
                    v = _sample_index(v, k)
                v = _strip_ref(v)
                vk = kind_of(v)
                if vk == "scalar":
                    s = scalar_item(v)[0]
                    if s in ("∞", "-∞"):
                        self._remember_number(key, v, raw_changes)
                elif vk in ("vector", "seq", "set", "map", "heap", "stack", "queue", "array", "stdarray"):
                    n = size_of(v, vk)
                    s = "size=%s" % n
                    if n is not None:
                        self._invalidate_extent(key, n, ix)
                else:
                    s = _item_short(v, 1)
            except Exception:
                continue
            if self.ilast.get(key) != s:
                self.ilast[key] = s
                ix[key] = s
                self._remember_index(key)

    def capture(self, bp, idx):
        f = gdb.newest_frame()
        fn = f.name() or "?"
        depth = 0
        x = f.older()
        while x is not None:
            depth += 1
            x = x.older()
        rec = {"s": idx, "l": bp.cp_line, "f": fn, "d": depth}
        fkey = (fn, depth)
        changed = {}
        local_sizes = {}
        local_numbers = {}
        if bp.cp_entry:
            rec["e"] = 1
            # 进入函数（含递归的新一层）：这一层的旧记录作废
            self.frame_last.pop(fkey, None)
            self.frame_names.pop(fkey, None)
            self.pending.pop(fkey, None)
            self.frame_ids.pop(fkey, None)
            self.binding_last.pop(fkey, None)
        else:
            last = self.frame_last.setdefault(fkey, {})
            names = []
            for sym in frame_symbols(f):
                try:
                    v = _strip_ref(sym.value(f))
                    k = kind_of(v)
                    if k == "scalar":
                        s = scalar_item(v)[0]
                        if s in ("∞", "-∞"):
                            local_numbers[clean_name(sym.name)] = v
                    elif k == "pointer":
                        s = pointer_str(v)
                    elif k == "string":
                        s = _string_repr(v, 40)
                        local_sizes[clean_name(sym.name)] = size_of(v, k)
                    elif k == "pair":
                        s = _item_short(v)
                    elif k in ("vector", "seq", "set", "map", "heap", "stack", "queue"):
                        n = size_of(v, k)
                        if n is None:
                            continue
                        s = "size=%d" % n
                        local_sizes[clean_name(sym.name)] = n
                    else:
                        continue
                except Exception:
                    continue
                if s.startswith("<"):
                    continue
                name = clean_name(sym.name)
                names.append(name)
                if last.get(name) != s:
                    last[name] = s
                    changed[name] = s
            if self.frame_names.get(fkey) != names:
                self.frame_names[fkey] = names
                rec["n"] = names
        if fkey not in self.frame_ids:
            self.frame_ids[fkey] = self.next_frame_id
            self.next_frame_id += 1
        bindings = self._bindings(f, self.frame_ids[fkey], bp.cp_entry)
        if self.binding_last.get(fkey) != bindings:
            self.binding_last[fkey] = bindings
            rec["b"] = bindings
        g = {}
        global_sizes = {}
        global_numbers = {}
        for sym in self.gscalars:
            try:
                value = _strip_ref(sym.value())
                s = scalar_item(value)[0]
                if s in ("∞", "-∞"):
                    global_numbers[clean_name(sym.name)] = value
            except Exception:
                continue
            name = clean_name(sym.name)
            if self.glast.get(name) != s:
                self.glast[name] = s
                g[name] = s
        for sym in self.gcontainers:
            try:
                v = _strip_ref(sym.value())
                k = kind_of(v)
                if k == "string":
                    s = _string_repr(v, 40)
                    global_sizes[clean_name(sym.name)] = size_of(v, k)
                else:
                    n = size_of(v, k)
                    if n is None:
                        continue
                    s = "size=%d" % n
                    global_sizes[clean_name(sym.name)] = n
            except Exception:
                continue
            name = clean_name(sym.name)
            if self.glast.get(name) != s:
                self.glast[name] = s
                g[name] = s
        ix = {}
        raw_changes = {}
        for scope, numbers in (("l", local_numbers), ("g", global_numbers)):
            for name, value in numbers.items():
                identity = bindings[scope].get(name)
                if identity is not None:
                    self._remember_number(identity + "|" + name, value, raw_changes)
        for scope, sizes in (("l", local_sizes), ("g", global_sizes)):
            for name, size in sizes.items():
                identity = bindings[scope].get(name)
                if identity is not None and size is not None:
                    self._invalidate_extent(identity + "|" + name, size, ix)
        if not bp.cp_entry:
            # 上一次在这个帧里那一行写过的位置（下标按当时的值固定），读出执行后的新值
            prev = self.pending.get(fkey)
            if prev:
                self._read_keys(prev, ix, f, bindings, raw_changes)
            keys = self._sub_keys(bp.cp_line, f, bindings)
            self._read_keys(keys, ix, f, bindings, raw_changes)
            self.pending[fkey] = keys
        if changed:
            rec["v"] = changed
        if g:
            rec["g"] = g
        if ix:
            rec["x"] = ix
        if raw_changes:
            rec["q"] = raw_changes
        return rec


_TRACER = [None]


def cmd_trace_start(req):
    if _TRACER[0] is not None:
        _TRACER[0].clear()
    t = Tracer(req)
    info = t.install()
    _TRACER[0] = t
    return info


def cmd_trace_status(req):
    t = _TRACER[0]
    if t is None:
        return {"active": False}
    t.flush()
    return {"active": True, "mode": t.mode, "count": t.count, "done": t.done, "truncated": t.truncated,
            "reason": t.reason, "errors": t.errors, "lastError": t.last_error}


def cmd_trace_clear(req):
    t = _TRACER[0]
    info = {"count": t.count if t else 0}
    if t is not None:
        if t.fh and t.reason is None:
            t.reason = req.get("reason", "stopped")
        t.clear()
    _TRACER[0] = None
    return info


def cmd_ping(req):
    return {"pong": True, "gdb": gdb.VERSION}


for _name, _fn in (("cpviz-config", cmd_config), ("cpviz-snapshot", cmd_snapshot), ("cpviz-children", cmd_children),
                   ("cpviz-window", cmd_window), ("cpviz-panel", cmd_panel), ("cpviz-eval", cmd_eval),
                   ("cpviz-set-variable", cmd_set_variable),
                   ("cpviz-trace-start", cmd_trace_start), ("cpviz-trace-status", cmd_trace_status),
                   ("cpviz-trace-clear", cmd_trace_clear), ("cpviz-ping", cmd_ping)):
    JsonCommand(_name, _fn)

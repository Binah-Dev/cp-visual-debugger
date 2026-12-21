# -*- coding: utf-8 -*-
"""
cpviz —— CP Visual Debugger 在 GDB 进程内运行的 Python 扩展 (v0.2.0, Python 3.9+ 兼容)。

职责：
  * 把变量转成“逻辑结构”的 JSON（直接内存解码 + libstdc++ pretty printer 兜底，带不变量与环路保护）
  * 大数组/deque/bitset/vector<bool> 分块整块读内存、做流式统计查询与无副作用下标求值
  * 执行轨迹录制（单次符号扫描 + 预编译下标表达式 + O(1) 栈深 + 单行循环/函数支持 + 可选范围/触发录制）
  * 确定性重放（单断点 ignore_count 快进 + 偏离检测）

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
import math
from decimal import Decimal, InvalidOperation

MARK_BEGIN = "@@CPVIZ@@"
MARK_END = "@@END@@"

# Python 3.9.7 兼容：256 字节 popcount 查表（禁止使用 3.10+ int.bit_count）
_POPCOUNT = bytes(bin(i).count("1") for i in range(256))
_MAX_SANE_SIZE = 1 << 28       # ~2.68e8 元素上限，拦截未初始化/损坏容器
_MAX_FALLBACK_COUNT = 1024     # printer 无 O(1) size 时的安全计数上限
_MAX_TREE_DEPTH = 128          # 红黑树/BST 单步上升下降安全上限（防指针环路死循环）
_CHUNK_ELEMS = 65536           # 批量聚合单块元素数（O(1) 内存 + find 提前退出）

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
    0x7f7f7f7f: "0x7f7f7f7f", -0x7f7f7f7f: "-0x7f7f7f7f",
    0x7f7f7f7f7f7f7f7f: "0x7f7f7f7f7f7f7f7f", -0x7f7f7f7f7f7f7f7f: "-0x7f7f7f7f7f7f7f7f",
    -0x3f3f3f40: "memset(0xc0)", -0x3f3f3f3f3f3f3f40: "memset(0xc0)",
}
CFG["sentinels"] = dict(DEFAULT_SENTINELS)

_SENTINEL_NAMES = {
    "LLONG_MAX": "9223372036854775807", "INT_MAX": "2147483647",
    "LLONG_MIN": "-9223372036854775808", "INT_MIN": "-2147483648",
    "UINT_MAX": "4294967295", "ULLONG_MAX": "18446744073709551615",
}


def _sanitize_json(obj):
    """兜底清洗，确保绝不向 JSON 写入非有限浮点数。"""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_json(x) for x in obj]
    if isinstance(obj, tuple):
        return [_sanitize_json(x) for x in obj]
    return obj


def emit(obj):
    try:
        payload = json.dumps(obj, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    except ValueError:
        payload = json.dumps(_sanitize_json(obj), ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    payload = payload.replace("@@", "\\u0040\\u0040")
    gdb.write(MARK_BEGIN + payload + MARK_END + "\n")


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

def _strip_ref_type(t):
    t = t.strip_typedefs()
    if t.code in (gdb.TYPE_CODE_REF, getattr(gdb, "TYPE_CODE_RVALUE_REF", -1)):
        t = t.target().strip_typedefs()
    return t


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


_ABI_RE = re.compile(r"\[abi:\w+\]")
_STD_NS_RE = re.compile(r"std::(?:__cxx11|__debug|__1|__8|pmr)::")


def clean_name(n):
    if not n:
        return ""
    if "[" not in n:
        return n
    return _ABI_RE.sub("", n)


def pretty_type(t):
    s = _ABI_RE.sub("", str(t))
    s = _STD_NS_RE.sub("std::", s)
    s = re.sub(r"std::basic_string<char, std::char_traits<char>, std::allocator<char> ?>", "std::string", s)
    s = re.sub(r"std::basic_string<wchar_t, std::char_traits<wchar_t>, std::allocator<wchar_t> ?>", "std::wstring", s)
    s = re.sub(r"std::basic_string_view<char, std::char_traits<char> ?>", "std::string_view", s)
    for p in ("std::allocator", "std::less", "std::hash", "std::equal_to", "std::char_traits", "std::tr1::hash"):
        s = _remove_arg(s, p)
    if s.startswith("__gnu_pbds::tree<"):
        s = re.sub(r", __gnu_pbds::rb_tree_tag.*>", ">", s)
        s = s.replace("__gnu_pbds::null_type", "null_type")
        s = s.replace("__gnu_pbds::", "pbds::")
    elif s.startswith("__gnu_pbds::"):
        s = re.sub(r", __gnu_pbds::direct_mask_range_hashing.*>", ">", s)
        s = s.replace("__gnu_pbds::", "pbds::")
    s = s.replace("std::", "")
    s = re.sub(r" >", ">", s)
    s = _drop_second_arg(s, "priority_queue", "vector")
    s = _drop_second_arg(s, "stack", "deque")
    s = _drop_second_arg(s, "queue", "deque")
    s = re.sub(r"(\w) \*", r"\1*", s)
    return s


_TEMPLATE_KIND = {
    "vector": "vector", "basic_string": "string", "basic_string_view": "string",
    "array": "stdarray",
    "deque": "seq", "list": "seq", "forward_list": "seq", "span": "seq", "valarray": "seq",
    "set": "set", "multiset": "set", "unordered_set": "set", "unordered_multiset": "set",
    "map": "map", "multimap": "map", "unordered_map": "map", "unordered_multimap": "map",
    "priority_queue": "heap", "stack": "stack", "queue": "queue",
    "pair": "pair", "tuple": "tuple", "bitset": "bitset",
    "optional": "struct", "variant": "struct",
}
_STD_TMPL_RE = re.compile(r"^std::(?:(?:__cxx11|__debug|__1|__8|pmr)::)?([A-Za-z_]\w*)\s*<")
_PBDS_TMPL_RE = re.compile(r"^__gnu_pbds::(tree|gp_hash_table|cc_hash_table)\s*<")
_kind_cache = {}
_globals_cache = {}


def _on_new_objfile(ev):
    _globals_cache.clear()
    _kind_cache.clear()


try:
    gdb.events.new_objfile.connect(_on_new_objfile)
except Exception:
    pass


def kind_of_type(t):
    """直接基于 gdb.Type 判定种类，不构造假 gdb.Value。"""
    try:
        t = _strip_ref_type(t).unqualified()
    except Exception:
        return "other"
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
            k = "struct"
            m = _STD_TMPL_RE.match(key)
            if m:
                k = _TEMPLATE_KIND.get(m.group(1), "struct")
                if k == "vector":
                    try:
                        if t.template_argument(0).strip_typedefs().code == gdb.TYPE_CODE_BOOL:
                            k = "seq"  # vector<bool> 走专用位解码
                    except Exception:
                        pass
            else:
                mp = _PBDS_TMPL_RE.match(key)
                if mp:
                    try:
                        mapped = str(t.template_argument(1).strip_typedefs())
                        k = "set" if "null_type" in mapped else "map"
                    except Exception:
                        k = "set"
            if len(_kind_cache) > 4096:
                _kind_cache.clear()
            _kind_cache[key] = k
        return k
    return "other"


def kind_of(v):
    """scalar / pointer / array / vector / string / stdarray / seq / set / map / heap / stack / queue /
    pair / tuple / bitset / struct / other"""
    return kind_of_type(v.type)


def is_scalar_type(t):
    t = _strip_ref_type(t)
    return t.code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR, gdb.TYPE_CODE_BOOL, gdb.TYPE_CODE_FLT, gdb.TYPE_CODE_ENUM)


def _norm_type_name(t):
    return _STD_NS_RE.sub("std::", str(_strip_ref_type(t).unqualified()))


def _is_pbds_tree(t):
    return _norm_type_name(t).startswith("__gnu_pbds::tree<")


def _is_pbds_gp_ht(t):
    return _norm_type_name(t).startswith("__gnu_pbds::gp_hash_table<")


def _is_pbds_cc_ht(t):
    return _norm_type_name(t).startswith("__gnu_pbds::cc_hash_table<")


def _is_std_deque(t):
    return _norm_type_name(t).startswith("std::deque<")


def _is_std_vector_bool(t):
    s = _norm_type_name(t)
    if not s.startswith("std::vector<"):
        return False
    try:
        return _strip_ref_type(t).template_argument(0).strip_typedefs().code == gdb.TYPE_CODE_BOOL
    except Exception:
        return False


def _is_std_list(t):
    return _norm_type_name(t).startswith("std::list<")


def _is_std_forward_list(t):
    return _norm_type_name(t).startswith("std::forward_list<")


def _is_std_span(t):
    return _norm_type_name(t).startswith("std::span<")


def _is_std_valarray(t):
    return _norm_type_name(t).startswith("std::valarray<")


def _is_std_string_view(t):
    return _norm_type_name(t).startswith("std::basic_string_view<")


def _is_std_optional(t):
    return _norm_type_name(t).startswith("std::optional<")


def _is_std_variant(t):
    return _norm_type_name(t).startswith("std::variant<")


def _is_std_rbtree(t):
    s = _norm_type_name(t)
    return s.startswith(("std::set<", "std::multiset<", "std::map<", "std::multimap<"))


def _is_std_hashtable(t):
    s = _norm_type_name(t)
    return s.startswith(("std::unordered_set<", "std::unordered_multiset<",
                         "std::unordered_map<", "std::unordered_multimap<"))


# ---------------------------------------------------------------- 标量格式化

def _is_char(t):
    if t.sizeof != 1:
        return False
    s = str(t.unqualified()).strip()
    return "char" in s and s != "unsigned char"


def scalar_item(v):
    """返回 (显示字符串, 数值或 None, 哨兵名或 None)"""
    t = _strip_ref_type(v.type)
    c = t.code
    try:
        if c == gdb.TYPE_CODE_BOOL:
            b = bool(int(v))
            return ("true" if b else "false", 1 if b else 0, None)
        if c == gdb.TYPE_CODE_FLT:
            try:
                f = float(v)
            except OverflowError:
                s = str(v)
                if "inf" in s.lower():
                    return (("-∞", None, "-INF") if s.startswith("-") else ("∞", None, "INF"))
                return (s, None, None)
            if math.isnan(f):
                return ("NaN", None, None)
            if math.isinf(f):
                return (("-∞", None, "-INF") if f < 0 else ("∞", None, "INF"))
            s = repr(f) if abs(f) < 1e15 else "%.6g" % f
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


def _bytes_popcount(raw):
    return sum(map(_POPCOUNT.__getitem__, raw))


def _ptr_sane(addr):
    return addr >= 0x1000


def _read_c_string(addr, limit=64):
    """尝试读取 C 字符串预览；非可读内存或非文本返回 None。"""
    if not _ptr_sane(addr):
        return None
    try:
        raw = gdb.selected_inferior().read_memory(addr, limit).tobytes()
    except Exception:
        return None
    nul = raw.find(b"\x00")
    trunc = nul < 0
    if nul >= 0:
        raw = raw[:nul]
    return raw.decode("utf-8", errors="replace"), trunc


# ---------------------------------------------------------------- 容器访问与安全不变量

def _printer(v):
    try:
        return gdb.default_visualizer(v)
    except Exception:
        return None


def _vector_bounds(v):
    """校验 std::vector 内部指针不变量，返回 (start_ptr, length) 或 None。"""
    impl = v["_M_impl"]
    st = impl["_M_start"]
    fi = impl["_M_finish"]
    en = impl["_M_end_of_storage"]
    sa, fa, ea = int(st), int(fi), int(en)
    if sa == 0 and fa == 0 and ea == 0:
        return st, 0
    if not _ptr_sane(sa) or sa > fa or fa > ea:
        return None
    elem_sz = st.type.strip_typedefs().target().sizeof
    if elem_sz <= 0:
        return None
    diff = fa - sa
    if diff % elem_sz != 0:
        return None
    n = diff // elem_sz
    if n < 0 or n > _MAX_SANE_SIZE or (ea - sa) // elem_sz > _MAX_SANE_SIZE:
        return None
    return st, n


def _vbool_bounds(v):
    """校验 std::vector<bool> 内部不变量，返回 (start_p, start_off, length, word_bytes) 或 None。"""
    impl = v["_M_impl"]
    st, fi = impl["_M_start"], impl["_M_finish"]
    en = impl["_M_end_of_storage"]
    sp, fp, ep = st["_M_p"], fi["_M_p"], en
    sa, fa, ea = int(sp), int(fp), int(ep)
    so, fo = int(st["_M_offset"]), int(fi["_M_offset"])
    wbytes = int(sp.type.strip_typedefs().target().sizeof)
    wbits = wbytes * 8
    if wbytes <= 0 or so < 0 or so >= wbits or fo < 0 or fo >= wbits:
        return None
    if sa == 0 and fa == 0 and ea == 0:
        return (sp, 0, 0, wbytes) if (so == 0 and fo == 0) else None
    if not _ptr_sane(sa) or sa > fa or fa > ea:
        return None
    if (fa - sa) % wbytes != 0:
        return None
    n = ((fa - sa) // wbytes) * wbits + fo - so
    if n < 0 or n > _MAX_SANE_SIZE:
        return None
    return sp, so, n, wbytes


def _deque_info(v):
    """校验 std::deque 内部不变量，返回 (start_iter, finish_iter, buf_elems, length) 或 None。"""
    impl = v["_M_impl"]
    mp = impl["_M_map"]
    msz = int(impl["_M_map_size"])
    s, f = impl["_M_start"], impl["_M_finish"]
    ma = int(mp)
    if not _ptr_sane(ma) or msz <= 0 or msz > (1 << 24):
        return None
    ptr_sz = mp.type.strip_typedefs().target().sizeof
    sn, fn = int(s["_M_node"]), int(f["_M_node"])
    if sn < ma or fn < sn or fn >= ma + msz * ptr_sz:
        return None
    if (fn - sn) % ptr_sz != 0:
        return None
    elem = _strip_ref_type(v.type).template_argument(0)
    sz = elem.sizeof
    if sz <= 0:
        return None
    buf = 512 // sz if sz < 512 else 1
    sf, sc, sl = int(s["_M_first"]), int(s["_M_cur"]), int(s["_M_last"])
    ff, fc, fl = int(f["_M_first"]), int(f["_M_cur"]), int(f["_M_last"])
    if not (_ptr_sane(sf) and sf <= sc <= sl and _ptr_sane(ff) and ff <= fc <= fl):
        return None
    if sl - sf != buf * sz or fl - ff != buf * sz:
        return None
    nodes = (fn - sn) // ptr_sz
    n = (nodes - 1) * buf + (fc - ff) // sz + (sl - sc) // sz
    if n < 0 or n > _MAX_SANE_SIZE:
        return None
    return s, f, buf, n


def _deque_size(v):
    info = _deque_info(v)
    return info[3] if info is not None else None


def _deque_item(v, idx, info=None):
    info = info or _deque_info(v)
    if info is None:
        raise IndexError("deque 未初始化")
    s, _, buf, n = info
    if idx < 0 or idx >= n:
        raise IndexError(idx)
    cur_off = int(s["_M_cur"] - s["_M_first"])
    total = cur_off + idx
    node_idx = total // buf
    in_buf = total % buf
    node_ptr = (s["_M_node"] + node_idx).dereference()
    return (node_ptr + in_buf).dereference()


def _string_info(v):
    """返回 (ptr_int, length, char_sizeof) 或 None。兼容 basic_string 与 basic_string_view。"""
    t = _strip_ref_type(v.type)
    if _is_std_string_view(t):
        n = int(v["_M_len"])
        p = v["_M_str"]
        pa = int(p)
        csz = p.type.strip_typedefs().target().sizeof
        if n < 0 or n > _MAX_SANE_SIZE or csz not in (1, 2, 4):
            return None
        if n > 0 and not _ptr_sane(pa):
            return None
        return pa, n, csz
    try:
        n = int(v["_M_string_length"])
        p = v["_M_dataplus"]["_M_p"]
        pa = int(p)
        csz = p.type.strip_typedefs().target().sizeof
        if n < 0 or n > _MAX_SANE_SIZE or csz not in (1, 2, 4):
            return None
        if n > 0 and not _ptr_sane(pa):
            return None
        return pa, n, csz
    except Exception:
        # 兼容旧版 COW std::string (_GLIBCXX_USE_CXX11_ABI=0)
        try:
            p = v["_M_dataplus"]["_M_p"]
            pa = int(p)
            if not _ptr_sane(pa):
                return None
            csz = p.type.strip_typedefs().target().sizeof
            rep_t = gdb.lookup_type(str(t.unqualified()) + "::_Rep").pointer()
            n = int((p.cast(rep_t) - 1).dereference()["_M_length"])
            if n < 0 or n > _MAX_SANE_SIZE or csz not in (1, 2, 4):
                return None
            return pa, n, csz
        except Exception:
            return None


def _span_info(v):
    t = _strip_ref_type(v.type)
    ptr = v["_M_ptr"]
    pa = int(ptr)
    try:
        ext = v["_M_extent"]
        fields = [f.name for f in ext.type.strip_typedefs().fields()]
        if "_M_extent_value" in fields:
            n = int(ext["_M_extent_value"])
        else:
            n = int(t.template_argument(1))
    except Exception:
        return None
    if n < 0 or n > _MAX_SANE_SIZE or (n > 0 and not _ptr_sane(pa)):
        return None
    return ptr, n


def _valarray_info(v):
    n = int(v["_M_size"])
    ptr = v["_M_data"]
    pa = int(ptr)
    if n < 0 or n > _MAX_SANE_SIZE or (n > 0 and not _ptr_sane(pa)):
        return None
    return ptr, n


def _rbtree_size(v):
    impl = v["_M_t"]["_M_impl"]
    n = int(impl["_M_node_count"])
    if n < 0 or n > _MAX_SANE_SIZE:
        return None
    if n > 0:
        hdr = impl["_M_header"]
        if not (_ptr_sane(int(hdr["_M_parent"])) and _ptr_sane(int(hdr["_M_left"]))):
            return None
    return n


def _hashtable_size(v):
    h = v["_M_h"]
    n = int(h["_M_element_count"])
    bc = int(h["_M_bucket_count"])
    if n < 0 or n > _MAX_SANE_SIZE or bc < 0 or bc > _MAX_SANE_SIZE:
        return None
    if n > 0 and not _ptr_sane(int(h["_M_before_begin"]["_M_nxt"])):
        return None
    return n


def _list_size(v):
    head = v["_M_impl"]["_M_node"]
    head_addr = int(head.address)
    nxt = int(head["_M_next"])
    if not _ptr_sane(nxt):
        return None
    try:
        n = int(head["_M_size"])
        if n < 0 or n > _MAX_SANE_SIZE:
            return None
        if n == 0 and nxt != head_addr:
            return None
        if n > 0 and nxt == head_addr:
            return None
        return n
    except Exception:
        # 旧 ABI list 没有 _M_size：带环路保护的安全计数
        seen = {head_addr}
        cur = head["_M_next"]
        n = 0
        while int(cur) != head_addr:
            addr = int(cur)
            if not _ptr_sane(addr) or addr in seen or n >= _MAX_FALLBACK_COUNT:
                return None if addr in seen or not _ptr_sane(addr) else n
            seen.add(addr)
            cur = cur.dereference()["_M_next"]
            n += 1
        return n


def _forward_list_size(v, cap=_MAX_FALLBACK_COUNT):
    head = v["_M_impl"]["_M_head"]
    cur = head["_M_next"]
    seen = set()
    n = 0
    while int(cur) != 0:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in seen:
            return None
        if n >= cap:
            return n
        seen.add(addr)
        cur = cur.dereference()["_M_next"]
        n += 1
    return n


def _pbds_tree_size(v):
    n = int(v["m_size"])
    if n < 0 or n > _MAX_SANE_SIZE:
        return None
    if n > 0 and not _ptr_sane(int(v["m_p_head"])):
        return None
    return n


def _pbds_ht_size(v):
    n = int(v["m_num_used_e"])
    cap = int(v["m_num_e"])
    if n < 0 or cap < 0 or n > cap or cap > _MAX_SANE_SIZE:
        return None
    if cap > 0 and not _ptr_sane(int(v["m_entries"])):
        return None
    return n


def size_of(v, k=None):
    n = _size_of(v, k)
    if n is not None and (n < 0 or n > _MAX_SANE_SIZE):
        return None      # 还没构造好（声明行上）或内存已损坏
    return n


def _size_of(v, k=None):
    v = _strip_ref(v)
    k = k or kind_of(v)
    t = _strip_ref_type(v.type)
    try:
        if k == "array":
            lo, hi = t.range()
            return hi - lo + 1
        if k == "vector":
            b = _vector_bounds(v)
            return b[1] if b is not None else None
        if k == "stdarray":
            # std::array<T, 0> 的 _M_elems 不是数组，直接取模板参数 N
            try:
                return int(t.template_argument(1))
            except Exception:
                return size_of(v["_M_elems"], "array")
        if k == "string":
            info = _string_info(v)
            return info[1] if info is not None else None
        if k in ("heap", "stack", "queue"):
            return size_of(v["c"])
        if k == "bitset":
            return int(t.template_argument(0))
        if k in ("set", "map"):
            if _is_pbds_tree(t):
                return _pbds_tree_size(v)
            if _is_pbds_gp_ht(t) or _is_pbds_cc_ht(t):
                return _pbds_ht_size(v)
            if _is_std_hashtable(t):
                return _hashtable_size(v)
            if _is_std_rbtree(t):
                return _rbtree_size(v)
        if k == "seq":
            if _is_std_deque(t):
                return _deque_size(v)
            if _is_std_vector_bool(t):
                b = _vbool_bounds(v)
                return b[2] if b is not None else None
            if _is_std_list(t):
                return _list_size(v)
            if _is_std_forward_list(t):
                return _forward_list_size(v)
            if _is_std_span(t):
                info = _span_info(v)
                return info[1] if info is not None else None
            if _is_std_valarray(t):
                info = _valarray_info(v)
                return info[1] if info is not None else None
    except Exception:
        return None
    pp = _printer(v)
    if pp is not None:
        if hasattr(pp, "num_children"):
            try:
                return int(pp.num_children())
            except Exception:
                pass
        try:
            m = re.search(r"(\d+) (?:element|elements|bits)", str(pp.to_string()))
            if m:
                return int(m.group(1))
        except Exception:
            pass
        if hasattr(pp, "children"):
            try:
                n = 0
                for _ in pp.children():
                    n += 1
                    if n >= _MAX_FALLBACK_COUNT:
                        break
                return n
            except Exception:
                pass
    return None


def _rbtree_node_type(v):
    """查找 std::_Rb_tree_node<Val> 指针类型。"""
    t = _strip_ref_type(v.type)
    # _M_t 的类型是 std::_Rb_tree<Key, Val, ...>
    tree_t = v["_M_t"].type.strip_typedefs()
    val_t = tree_t.template_argument(1)
    for prefix in ("std::_Rb_tree_node<", "std::__8::_Rb_tree_node<"):
        try:
            return gdb.lookup_type("%s%s>" % (prefix, str(val_t))).pointer()
        except Exception:
            pass
    # 兜底：通过 typedef _Link_type
    try:
        return gdb.lookup_type(str(tree_t.unqualified()) + "::_Link_type")
    except Exception:
        return None


def _rbtree_node_val(node_ref, val_t):
    try:
        return node_ref["_M_value_field"]
    except Exception:
        pass
    return node_ref["_M_storage"].address.cast(val_t.pointer()).dereference()


def _rbtree_iter_slice(v, start, count, is_map):
    """带环路与高度上限保护的 std::set/map 中序遍历。"""
    n = _rbtree_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    node_ptr_t = _rbtree_node_type(v)
    if node_ptr_t is None:
        return None
    tree_t = v["_M_t"].type.strip_typedefs()
    val_t = tree_t.template_argument(1)
    hdr = v["_M_t"]["_M_impl"]["_M_header"]
    hdr_addr = int(hdr.address)
    node = hdr["_M_left"]
    visited = set()
    out = []
    idx = 0
    limit = min(n, start + count)
    while idx < limit:
        addr = int(node)
        if not _ptr_sane(addr) or addr == hdr_addr or addr in visited:
            break
        visited.add(addr)
        if idx >= start:
            nv = _rbtree_node_val(node.cast(node_ptr_t).dereference(), val_t)
            out.append((nv["first"], nv["second"]) if is_map else nv)
        idx += 1
        if idx >= limit:
            break
        # 前进到中序后继（带 _MAX_TREE_DEPTH 防死循环）
        nd = node.dereference()
        right = nd["_M_right"]
        if int(right) != 0:
            cur = right
            steps = 0
            while steps < _MAX_TREE_DEPTH:
                ca = int(cur)
                if not _ptr_sane(ca):
                    return out
                left = cur.dereference()["_M_left"]
                if int(left) == 0:
                    break
                cur = left
                steps += 1
            else:
                break
            node = cur
        else:
            cur = node
            parent = nd["_M_parent"]
            steps = 0
            while steps < _MAX_TREE_DEPTH:
                pa = int(parent)
                if not _ptr_sane(pa):
                    return out
                if int(cur) != int(parent.dereference()["_M_right"]):
                    break
                cur = parent
                parent = parent.dereference()["_M_parent"]
                steps += 1
            else:
                break
            if int(cur.dereference()["_M_right"]) != int(parent):
                node = parent
            else:
                node = cur
    return out


def _hashtable_node_type(v):
    h = v["_M_h"]
    ht = h.type.strip_typedefs()
    val_t = ht.template_argument(1)
    cached = False
    try:
        traits = ht.template_argument(9).strip_typedefs()
        cached = bool(int(traits.template_argument(0)))
    except Exception:
        pass
    flag = "true" if cached else "false"
    for cand in (
        "std::__detail::_Hash_node<%s, %s>" % (str(val_t), flag),
        "std::__detail::_Hash_node<%s, %s>" % (str(val_t), "false" if cached else "true"),
    ):
        try:
            return gdb.lookup_type(cand).pointer(), val_t
        except Exception:
            pass
    return None, val_t


def _hashtable_iter_slice(v, start, count, is_map):
    """带环路保护的 std::unordered_set/map 遍历。"""
    n = _hashtable_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    node_ptr_t, val_t = _hashtable_node_type(v)
    if node_ptr_t is None:
        return None
    cur = v["_M_h"]["_M_before_begin"]["_M_nxt"]
    visited = set()
    out = []
    idx = 0
    limit = min(n, start + count)
    while idx < limit and int(cur) != 0:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in visited:
            break
        visited.add(addr)
        elt = cur.cast(node_ptr_t).dereference()
        if idx >= start:
            nv = elt["_M_storage"].address.cast(val_t.pointer()).dereference()
            out.append((nv["first"], nv["second"]) if is_map else nv)
        cur = elt["_M_nxt"]
        idx += 1
    return out


def _list_iter_slice(v, start, count):
    """带环路保护的 std::list 遍历。"""
    n = _list_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    t = _strip_ref_type(v.type)
    elem_t = t.template_argument(0)
    node_ptr_t = None
    for cand in ("std::_List_node<%s>" % str(elem_t), str(t.unqualified()) + "::_Node"):
        try:
            node_ptr_t = gdb.lookup_type(cand).pointer()
            break
        except Exception:
            pass
    if node_ptr_t is None:
        return None
    head = v["_M_impl"]["_M_node"]
    head_addr = int(head.address)
    cur = head["_M_next"]
    visited = {head_addr}
    out = []
    idx = 0
    limit = min(n, start + count)
    while idx < limit:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in visited:
            break
        visited.add(addr)
        elt = cur.cast(node_ptr_t).dereference()
        if idx >= start:
            try:
                nv = elt["_M_data"]
            except Exception:
                nv = elt["_M_storage"].address.cast(elem_t.pointer()).dereference()
            out.append(nv)
        cur = elt["_M_next"]
        idx += 1
    return out


def _forward_list_iter_slice(v, start, count):
    """带环路保护的 std::forward_list 遍历。"""
    t = _strip_ref_type(v.type)
    elem_t = t.template_argument(0)
    node_ptr_t = None
    for cand in ("std::_Fwd_list_node<%s>" % str(elem_t), str(t.unqualified()) + "::_Node"):
        try:
            node_ptr_t = gdb.lookup_type(cand).pointer()
            break
        except Exception:
            pass
    if node_ptr_t is None:
        return None
    cur = v["_M_impl"]["_M_head"]["_M_next"]
    visited = set()
    out = []
    idx = 0
    limit = start + count
    while idx < limit and int(cur) != 0:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in visited:
            break
        visited.add(addr)
        elt = cur.cast(node_ptr_t).dereference()
        if idx >= start:
            nv = elt["_M_storage"].address.cast(elem_t.pointer()).dereference()
            out.append(nv)
        cur = elt["_M_next"]
        idx += 1
    return out


def _pbds_tree_iter_slice(v, start, count, is_map):
    """带环路与深度保护的 __gnu_pbds::tree 中序遍历。"""
    n = _pbds_tree_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    head = v["m_p_head"]
    head_addr = int(head)
    node = head.dereference()["m_p_left"]
    visited = set()
    out = []
    idx = 0
    limit = min(n, start + count)
    while idx < limit:
        addr = int(node)
        if not _ptr_sane(addr) or addr == head_addr or addr in visited:
            break
        visited.add(addr)
        nd = node.dereference()
        if idx >= start:
            mv = nd["m_value"]
            out.append((mv["first"], mv["second"]) if is_map else mv)
        idx += 1
        if idx >= limit:
            break
        right = nd["m_p_right"]
        if int(right) != 0:
            cur = right
            steps = 0
            while steps < _MAX_TREE_DEPTH:
                ca = int(cur)
                if not _ptr_sane(ca):
                    return out
                left = cur.dereference()["m_p_left"]
                if int(left) == 0:
                    break
                cur = left
                steps += 1
            else:
                break
            node = cur
        else:
            cur = node
            parent = nd["m_p_parent"]
            steps = 0
            while steps < _MAX_TREE_DEPTH:
                pa = int(parent)
                if not _ptr_sane(pa):
                    return out
                if int(cur) != int(parent.dereference()["m_p_right"]):
                    break
                cur = parent
                parent = parent.dereference()["m_p_parent"]
                steps += 1
            else:
                break
            if int(cur.dereference()["m_p_right"]) != int(parent):
                node = parent
            else:
                node = cur
    return out


def _pbds_gp_ht_iter_slice(v, start, count, is_map):
    n = _pbds_ht_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    cap = int(v["m_num_e"])
    entries = v["m_entries"]
    valid_stat = 1
    try:
        st_type = entries.dereference()["m_stat"].type.strip_typedefs()
        for f in st_type.fields():
            if f.name and f.name.endswith("valid_entry_status"):
                valid_stat = int(f.enumval)
                break
    except Exception:
        pass
    out = []
    idx = 0
    limit = min(n, start + count)
    for i in range(cap):
        en = entries[i]
        if int(en["m_stat"]) == valid_stat:
            if idx >= start:
                mv = en["m_value"]
                out.append((mv["first"], mv["second"]) if is_map else mv)
            idx += 1
            if idx >= limit:
                break
    return out


def _pbds_cc_ht_iter_slice(v, start, count, is_map):
    n = _pbds_ht_size(v)
    if n is None or n == 0 or start >= n or count <= 0:
        return []
    cap = int(v["m_num_e"])
    entries = v["m_entries"]
    out = []
    idx = 0
    limit = min(n, start + count)
    visited = set()
    for i in range(cap):
        cur = entries[i]
        while int(cur) != 0 and idx < limit:
            addr = int(cur)
            if not _ptr_sane(addr) or addr in visited:
                break
            visited.add(addr)
            nd = cur.dereference()
            if idx >= start:
                mv = nd["m_value"]
                out.append((mv["first"], mv["second"]) if is_map else mv)
            idx += 1
            cur = nd["m_p_next"]
        if idx >= limit:
            break
    return out


def _tuple_direct_items(v):
    """无 pretty printer 时递归展开 GCC std::tuple 继承树。"""
    out = []
    cur = v
    nodes = cur.type.strip_typedefs().fields()
    if not nodes:
        return []
    if len(nodes) == 1 or (len(nodes) == 2 and "__tuple_base" in str(nodes[1].type)):
        cur = cur.cast(nodes[0].type)
    steps = 0
    while cur is not None and steps < 64:
        steps += 1
        fs = cur.type.strip_typedefs().fields()
        if not fs:
            break
        if len(fs) == 1:
            impl = cur.cast(fs[0].type)
            cur = None
        elif len(fs) == 2:
            impl = cur.cast(fs[1].type)
            cur = cur.cast(fs[0].type)
        else:
            break
        ifs = impl.type.strip_typedefs().fields()
        if ifs and ifs[0].name == "_M_head_impl":
            out.append(impl["_M_head_impl"])
        else:
            out.append(impl)
    return out


def _optional_state(v):
    """返回 (has_value: bool, value_or_None) 或 None。"""
    try:
        payload = v["_M_payload"]
        engaged = bool(int(payload["_M_engaged"]))
        if not engaged:
            return False, None
        inner = payload["_M_payload"]
        try:
            return True, inner["_M_value"]
        except Exception:
            return True, inner
    except Exception:
        pp = _printer(v)
        if pp is not None:
            try:
                ts = str(pp.to_string())
                if "no contained value" in ts:
                    return False, None
                ch = list(itertools.islice(pp.children(), 1)) if hasattr(pp, "children") else []
                return True, (ch[0][1] if ch else None)
            except Exception:
                pass
    return None


def _variant_state(v):
    """返回 (index: int, value_or_None) 或 None。"""
    pp = _printer(v)
    if pp is not None:
        try:
            idx = int(v["_M_index"])
        except Exception:
            idx = -1
        try:
            ts = str(pp.to_string())
            if "no contained value" in ts or "valueless" in ts:
                return -1, None
            ch = list(itertools.islice(pp.children(), 1)) if hasattr(pp, "children") else []
            return idx, (ch[0][1] if ch else None)
        except Exception:
            pass
    try:
        idx = int(v["_M_index"])
        t = _strip_ref_type(v.type)
        alt_t = t.template_argument(idx)
        val = v["_M_u"].address.cast(alt_t.pointer()).dereference()
        return idx, val
    except Exception:
        return None


def _bitset_raw_bytes(v, n):
    """一次 read_memory 读取 bitset 底层字节，返回 (raw_bytes, word_bytes) 或 (None, 0)。"""
    if not n or n <= 0:
        return b"", 1
    try:
        words = v["_M_w"]
    except Exception:
        return b"", 1
    wt = words.type.strip_typedefs()
    nbytes = (n + 7) // 8
    if wt.code == gdb.TYPE_CODE_ARRAY:
        wbytes = wt.target().sizeof
        addr = int(words.address)
        total_bytes = wt.sizeof
    else:
        wbytes = wt.sizeof
        addr = int(words.address) if words.address is not None else None
        total_bytes = wbytes
    if addr is not None and _ptr_sane(addr):
        try:
            raw = gdb.selected_inferior().read_memory(addr, min(total_bytes, nbytes)).tobytes()
            return raw, wbytes
        except Exception:
            pass
    # 寄存器或无法读地址时逐字组装
    if wt.code != gdb.TYPE_CODE_ARRAY:
        return int(words).to_bytes(wbytes, "little", signed=False)[:nbytes], wbytes
    return None, wbytes


def _bitset_stats(v, n):
    """返回 (ones_count, first_64_set_bits, bits_hex_if_le_64)。Python 3.9 安全。"""
    if not n or n <= 0:
        return 0, [], "0x0"
    raw, _ = _bitset_raw_bytes(v, n)
    if raw is None:
        return 0, [], None
    rem = n & 7
    if rem and len(raw) * 8 > n:
        mask = (1 << rem) - 1
        raw = raw[:-1] + bytes([raw[-1] & mask])
    ones = _bytes_popcount(raw)
    set_bits = []
    for bi, byte in enumerate(raw):
        if not byte:
            continue
        base = bi * 8
        b = byte
        while b:
            lsb = b & -b
            bit = lsb.bit_length() - 1
            idx = base + bit
            if idx < n:
                set_bits.append(idx)
                if len(set_bits) >= 64:
                    break
            b ^= lsb
        if len(set_bits) >= 64:
            break
    bits_hex = None
    if n <= 64:
        bits_hex = "0x%x" % int.from_bytes(raw, "little", signed=False)
    return ones, set_bits, bits_hex


def _bitset_slice(v, start, count, n):
    if not n or start >= n or count <= 0:
        return []
    end = min(n, start + count)
    try:
        words = v["_M_w"]
    except Exception:
        return [("[%d]" % i, 0) for i in range(start, end)]
    wt = words.type.strip_typedefs()
    addr = int(words.address) if words.address is not None else None
    if addr is not None and _ptr_sane(addr):
        b0 = start // 8
        b1 = (end - 1) // 8 + 1
        try:
            raw = gdb.selected_inferior().read_memory(addr + b0, b1 - b0).tobytes()
            return [("[%d]" % i, (raw[(i // 8) - b0] >> (i & 7)) & 1) for i in range(start, end)]
        except Exception:
            pass
    out = []
    if wt.code == gdb.TYPE_CODE_ARRAY:
        wbits = wt.target().sizeof * 8
        cache = {}
        for i in range(start, end):
            wi = i // wbits
            w = cache.get(wi)
            if w is None:
                w = int(words[wi])
                cache[wi] = w
            out.append(("[%d]" % i, (w >> (i % wbits)) & 1))
    else:
        w = int(words)
        for i in range(start, end):
            out.append(("[%d]" % i, (w >> i) & 1))
    return out


def _vbool_slice(v, start, count):
    """一次 read_memory 读取 std::vector<bool> 切片。"""
    b = _vbool_bounds(v)
    if b is None:
        return []
    sp, so, n, wbytes = b
    if start >= n or count <= 0:
        return []
    end = min(n, start + count)
    bit_lo = so + start
    bit_hi = so + end
    b0 = bit_lo // 8
    b1 = (bit_hi - 1) // 8 + 1
    raw = gdb.selected_inferior().read_memory(int(sp) + b0, b1 - b0).tobytes()
    out = []
    for i in range(start, end):
        pos = so + i
        val = bool((raw[(pos // 8) - b0] >> (pos & 7)) & 1)
        out.append(("[%d]" % i, val))
    return out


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
                _, kval = next(it)
                _, vval = next(it)
            except StopIteration:
                break
            if idx >= start:
                out.append((kval, vval))
                if len(out) >= count:
                    break
            idx += 1
        return out, "map"
    return [c[1] for c in itertools.islice(it, start, start + count)], hint


def items_of(v, start, count, k=None):
    """返回 [(名字, gdb.Value 或 python 值)] 序列；map 返回 [(None, (key, value))]。"""
    v = _strip_ref(v)
    k = k or kind_of(v)
    if count <= 0:
        return []
    if start < 0:
        start = 0
    t = _strip_ref_type(v.type)
    if k == "array":
        n = size_of(v, k)
        if n is None or start >= n:
            return []
        end = min(n, start + count)
        return [("[%d]" % i, v[i]) for i in range(start, end)]
    if k == "stdarray":
        n = size_of(v, k)
        if n is None or n == 0 or start >= n:
            return []
        return items_of(v["_M_elems"], start, count, "array")
    if k == "vector":
        b = _vector_bounds(v)
        if b is None:
            return []
        base, n = b
        if start >= n:
            return []
        end = min(n, start + count)
        return [("[%d]" % i, (base + i).dereference()) for i in range(start, end)]
    if k in ("heap", "stack", "queue"):
        return items_of(v["c"], start, count)
    if k == "bitset":
        n = size_of(v, k)
        return _bitset_slice(v, start, count, n)
    if k == "pair":
        return [("first", v["first"]), ("second", v["second"])][start:start + count]
    if k == "string":
        return []
    if k == "pointer":
        addr = int(v)
        if not _ptr_sane(addr):
            return []
        tt = t.target().strip_typedefs()
        if tt.code == gdb.TYPE_CODE_VOID:
            return []
        out = []
        for i in range(start, start + count):
            try:
                elem = (v + i).dereference()
                # 触发内存可读校验（非聚合立即读）
                if is_scalar_type(tt):
                    int(elem) if tt.code != gdb.TYPE_CODE_FLT else float(elem)
                out.append(("[%d]" % i, elem))
            except Exception:
                break
        return out
    if k == "seq":
        if _is_std_deque(t):
            info = _deque_info(v)
            if info is None or start >= info[3]:
                return []
            end = min(info[3], start + count)
            return [("[%d]" % i, _deque_item(v, i, info)) for i in range(start, end)]
        if _is_std_vector_bool(t):
            return _vbool_slice(v, start, count)
        if _is_std_span(t):
            info = _span_info(v)
            if info is None or start >= info[1]:
                return []
            ptr, n = info
            end = min(n, start + count)
            return [("[%d]" % i, (ptr + i).dereference()) for i in range(start, end)]
        if _is_std_valarray(t):
            info = _valarray_info(v)
            if info is None or start >= info[1]:
                return []
            ptr, n = info
            end = min(n, start + count)
            return [("[%d]" % i, (ptr + i).dereference()) for i in range(start, end)]
        if _is_std_list(t):
            res = _list_iter_slice(v, start, count)
            if res is not None:
                return [("[%d]" % (start + i), x) for i, x in enumerate(res)]
        if _is_std_forward_list(t):
            res = _forward_list_iter_slice(v, start, count)
            if res is not None:
                return [("[%d]" % (start + i), x) for i, x in enumerate(res)]
    if k in ("set", "map"):
        is_map = (k == "map")
        res = None
        if _is_pbds_tree(t):
            res = _pbds_tree_iter_slice(v, start, count, is_map)
        elif _is_pbds_gp_ht(t):
            res = _pbds_gp_ht_iter_slice(v, start, count, is_map)
        elif _is_pbds_cc_ht(t):
            res = _pbds_cc_ht_iter_slice(v, start, count, is_map)
        elif _is_std_rbtree(t):
            res = _rbtree_iter_slice(v, start, count, is_map)
        elif _is_std_hashtable(t):
            res = _hashtable_iter_slice(v, start, count, is_map)
        if res is not None:
            if is_map:
                return [(None, kv) for kv in res]
            return [("[%d]" % (start + i), x) for i, x in enumerate(res)]
    if k in ("struct", "tuple"):
        if k == "tuple":
            ch, _ = _children_slice(v, 0, 64)
            if ch is None:
                ch = _tuple_direct_items(v)
            if ch is not None:
                return [("[%d]" % i, x) for i, x in enumerate(ch)][start:start + count]
        if _is_std_optional(t):
            st = _optional_state(v)
            if st is not None:
                engaged, val = st
                out = [("has_value", engaged)]
                if engaged and val is not None:
                    out.append(("value", val))
                return out[start:start + count]
        if _is_std_variant(t):
            st = _variant_state(v)
            if st is not None:
                idx, val = st
                out = [("index", idx)]
                if val is not None:
                    out.append(("value", val))
                return out[start:start + count]
        out = []
        anon_idx = 0
        for f in t.fields():
            if f.artificial or (getattr(f, "is_base_class", False) and not f.name):
                continue
            if getattr(f, "is_base_class", False):
                out.append(("<%s>" % f.name, v.cast(f.type)))
                continue
            if not hasattr(f, "bitpos"):  # static member
                continue
            name = f.name
            if not name:
                name = "<anon#%d>" % anon_idx
                anon_idx += 1
            try:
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
            idx = int(arg)
            k = kind_of(v)
            if k == "pointer":
                addr = int(v)
                if not _ptr_sane(addr):
                    raise IndexError("空指针或无效指针")
                v = (v + idx).dereference()
                continue
            if k == "string":
                info = _string_info(v)
                if info is None or idx < 0 or idx >= info[1]:
                    raise IndexError("下标 %s 越界" % arg)
                p = v["_M_str"] if _is_std_string_view(v.type) else v["_M_dataplus"]["_M_p"]
                v = (p + idx).dereference()
                continue
            it = items_of(v, idx, 1, k)
            if not it:
                raise IndexError("下标 %s 越界" % arg)
            v = it[0][1]
        elif op == "f":
            k = kind_of(v)
            if k == "pointer":
                addr = int(v)
                if not _ptr_sane(addr):
                    raise ValueError("空指针无法访问字段 %s" % arg)
                v = v.dereference()
                k = kind_of(v)
            if k in ("pair", "struct") and not str(arg).startswith("<"):
                try:
                    v = v[arg]
                    continue
                except Exception:
                    pass
            found = None
            for name, val in items_of(v, 0, 10000, k):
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
    if k == "bitset":
        n = size_of(x, k)
        return "bitset<%s>" % ("?" if n is None else n)
    if k == "struct" or k == "tuple":
        t = _strip_ref_type(x.type)
        if _is_std_optional(t):
            st = _optional_state(x)
            if st is not None:
                return "nullopt" if not st[0] else "opt(%s)" % _item_short(st[1], depth + 1)
        if _is_std_variant(t):
            st = _variant_state(x)
            if st is not None:
                return "valueless" if st[0] < 0 else "var[%d]=%s" % (st[0], _item_short(st[1], depth + 1))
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


def _escape_str(s):
    return s.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t").replace('"', '\\"')


def _string_read_raw(v, limit=None):
    """返回 (unescaped_str, truncated) 或 None。支持 char/wchar_t/char16_t/char32_t。"""
    limit = limit or CFG["strLimit"]
    info = _string_info(v)
    if info is None:
        return None
    pa, n, csz = info
    if n == 0:
        return "", False
    take = min(n, limit)
    raw = gdb.selected_inferior().read_memory(pa, take * csz).tobytes()
    enc = "utf-8" if csz == 1 else ("utf-16-le" if csz == 2 else "utf-32-le")
    s = raw.decode(enc, errors="replace")
    return s, n > limit


def _string_repr(v, limit=None):
    limit = limit or CFG["strLimit"]
    try:
        res = _string_read_raw(v, limit)
        if res is not None:
            s, trunc = res
            return '"%s"%s' % (_escape_str(s), "…" if trunc else "")
    except Exception:
        pass
    pp = _printer(v)
    if pp is not None:
        try:
            return str(pp.to_string())
        except Exception:
            pass
    return "<string>"


def _char_array_preview(v, n):
    """对 char s[N] 返回 C 字符串预览（兼容 0-index 和 1-index scanf('%s', s+1)），不是文本返回 None。"""
    if not n or n <= 1 or v.address is None:
        return None
    try:
        addr = int(v.address)
        if not _ptr_sane(addr):
            return None
        raw = gdb.selected_inferior().read_memory(addr, min(n, 65)).tobytes()
    except Exception:
        return None
    if not raw:
        return None
    one_idx = False
    if raw[0] == 0:
        if len(raw) > 1 and 32 <= raw[1] < 127:
            raw = raw[1:]
            one_idx = True
        else:
            return None
    nul = raw.find(b"\x00")
    trunc = nul < 0
    seg = raw if trunc else raw[:nul]
    if not seg:
        return None
    printable = sum(1 for b in seg if 32 <= b < 127 or b in (9, 10, 13))
    if printable < len(seg):
        return None
    s = _escape_str(seg.decode("ascii", errors="replace"))
    prefix = "(1-idx) " if one_idx else ""
    return '%s"%s"%s' % (prefix, s, "…" if trunc and n > 64 else "")


def summary(v, preview=None, depth=0):
    preview = CFG["preview"] if preview is None else preview
    v = _strip_ref(v)
    k = kind_of(v)
    if k == "scalar":
        return scalar_item(v)[0]
    if k == "pointer":
        addr = int(v)
        if addr == 0:
            return "nullptr"
        tt = _strip_ref_type(v.type).target().strip_typedefs()
        if _is_char(tt):
            cs = _read_c_string(addr, 40)
            if cs is not None:
                return '0x%x "%s"%s' % (addr, _escape_str(cs[0]), "…" if cs[1] else "")
        return "0x%x" % addr
    if k == "string":
        return _string_repr(v)
    if k == "pair":
        return _item_short(v)
    if k in ("struct", "tuple"):
        return _item_short(v, depth)
    if k == "array":
        et = _strip_ref_type(v.type).target()
        if not is_scalar_type(et) and kind_of_type(et) not in ("pair",):
            return pretty_type(v.type)
        n = size_of(v, k)
        if _is_char(et.strip_typedefs()):
            cp = _char_array_preview(v, n)
            if cp is not None:
                return cp
    n = size_of(v, k)
    ns = "?" if n is None else str(n)
    if k == "bitset":
        try:
            ones, _, _ = _bitset_stats(v, n or 0)
            return "bitset<%s> count=%d" % (ns, ones)
        except Exception:
            return "bitset<%s>" % ns
    if k == "map":
        parts = ["%s→%s" % (_item_short(kv[0], depth + 1), _item_short(kv[1], depth + 1))
                 for _, kv in items_of(v, 0, min(preview, 5), k)]
        more = ", …" if n and n > len(parts) else ""
        return "size=%s {%s%s}" % (ns, ", ".join(parts), more)
    its = items_of(v, 0, preview, k)
    parts = [_item_short(x, depth + 1) for _, x in its]
    more = ", …" if n and n > len(parts) else ""
    body = "{%s%s}" % (", ".join(parts), more)
    if k == "array":
        return body
    return "size=%s %s" % (ns, body)


def _pointer_readable(v):
    """检查非空指针是否指向可读的非 void 对象。"""
    try:
        addr = int(v)
        if not _ptr_sane(addr):
            return False
        tt = _strip_ref_type(v.type).target().strip_typedefs()
        if tt.code in (gdb.TYPE_CODE_VOID, gdb.TYPE_CODE_FUNC):
            return False
        gdb.selected_inferior().read_memory(addr, 1)
        return True
    except Exception:
        return False


def expandable(v, k=None):
    v = _strip_ref(v)
    k = k or kind_of(v)
    if k == "pointer":
        return _pointer_readable(v)
    return k not in ("scalar", "string", "other")


def _heap_order(t):
    try:
        cmp_t = _strip_ref_type(t).template_argument(2).strip_typedefs()
        cs = str(cmp_t)
        if "greater<" in cs or "greater " in cs:
            return "min"
        if "less<" in cs or "less " in cs:
            return "max"
    except Exception:
        pass
    return "max"


def _infer_adj_index_base(v, k):
    """轻量探测邻接表是否为 1-indexed（row 0 为空且后续行非空）。"""
    try:
        n = size_of(v, k)
        if not n or n < 2:
            return None
        r0 = items_of(v, 0, 1, k)
        if not r0:
            return None
        s0 = size_of(_strip_ref(r0[0][1]))
        if s0 is None:
            return None
        if s0 > 0:
            return 0
        for _, r in items_of(v, 1, min(n - 1, 8), k):
            sr = size_of(_strip_ref(r))
            if sr and sr > 0:
                return 1
    except Exception:
        pass
    return None


def _is_adj_elem(t):
    """元素类型是否像邻接表的一行：vector<int> / pair<int,...> / array<int,2> / tuple<int,...> / Edge"""
    try:
        t = _strip_ref_type(t)
        ek = kind_of_type(t)
        if ek not in ("vector", "seq"):
            return False
        inner = _strip_ref_type(t.template_argument(0))
        if inner.code == gdb.TYPE_CODE_INT:
            return True
        ik = kind_of_type(inner)
        if ik == "pair":
            return _strip_ref_type(inner.template_argument(0)).code == gdb.TYPE_CODE_INT
        if ik == "stdarray":
            return (_strip_ref_type(inner.template_argument(0)).code == gdb.TYPE_CODE_INT
                    and int(inner.template_argument(1)) >= 2)
        if ik == "tuple":
            return _strip_ref_type(inner.template_argument(0)).code == gdb.TYPE_CODE_INT
        if inner.code == gdb.TYPE_CODE_STRUCT:
            fs = [f for f in inner.fields()
                  if hasattr(f, "bitpos") and not getattr(f, "is_base_class", False) and not f.artificial]
            if fs and _strip_ref_type(fs[0].type).code == gdb.TYPE_CODE_INT:
                return True
    except Exception:
        pass
    return False


def meta(name, v, path_root=None, skip_summary=False):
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
        if k == "heap":
            d["heapOrder"] = _heap_order(v.type)
        if k == "scalar":
            s, num, sen = scalar_item(v)
            d["value"] = s
            if sen:
                d["inf"] = sen
                if num is not None:
                    d["raw"] = str(num)
        elif k == "pointer":
            addr = int(v)
            d["ptrAddr"] = "nullptr" if addr == 0 else "0x%x" % addr
            d["ptrNull"] = (addr == 0)
            d["value"] = summary(v) if not skip_summary else d["ptrAddr"]
        else:
            d["value"] = "" if skip_summary else summary(v)
        d["expandable"] = expandable(v, k)
        if k in ("array", "stdarray"):
            et = _strip_ref_type(v.type).target() if k == "array" else _strip_ref_type(v.type).template_argument(0)
            ek = kind_of_type(et)
            d["elem"] = ek
            if ek in ("array", "stdarray"):
                d["shape"] = "grid"
            elif ek in ("vector", "seq") and _is_adj_elem(et):
                d["shape"] = "adj"
                ib = _infer_adj_index_base(v, k)
                if ib is not None:
                    d["indexBase"] = ib
        elif k == "vector":
            et = _strip_ref_type(v.type).template_argument(0)
            ek = kind_of_type(et)
            d["elem"] = ek
            if ek in ("vector", "array", "stdarray"):
                d["shape"] = "grid"
                if _is_adj_elem(et):
                    d["shape2"] = "adj"
                    ib = _infer_adj_index_base(v, k)
                    if ib is not None:
                        d["indexBase"] = ib
    except Exception as e:  # noqa
        d["value"] = "<%s>" % e
        d["expandable"] = False
    return d


# ---------------------------------------------------------------- 窗口（面板用）

def _summary_from_view(v, k, size, view):
    """由已读取的 view 派生摘要字符串，避免 cmd_panel 重复读取容器元素。"""
    if k == "string":
        return view.get("value", "<string>")
    if k == "bitset":
        ns = "?" if size is None else str(size)
        ones = view.get("onesCount")
        return ("bitset<%s> count=%d" % (ns, ones)) if ones is not None else ("bitset<%s>" % ns)
    if k == "map":
        ns = "?" if size is None else str(size)
        entries = view.get("entries") or []
        parts = ["%s→%s" % (e[0], e[1]) for e in entries[:5]]
        more = ", …" if size and size > len(parts) else ""
        return "size=%s {%s%s}" % (ns, ", ".join(parts), more)
    if k in ("struct", "tuple", "pair"):
        fields = view.get("fields") or []
        if k == "struct":
            t = _strip_ref_type(v.type)
            if _is_std_optional(t):
                if fields and fields[0][0] == "has_value":
                    if fields[0][1] == "false":
                        return "nullopt"
                    return "opt(%s)" % (fields[1][1] if len(fields) > 1 else "")
            if _is_std_variant(t):
                if fields and fields[0][0] == "index":
                    if fields[0][1] == "-1":
                        return "valueless"
                    return "var[%s]=%s" % (fields[0][1], fields[1][1] if len(fields) > 1 else "?")
        if k == "pair" and len(fields) == 2:
            return "(%s,%s)" % (fields[0][1], fields[1][1])
        parts = [("%s=%s" % (f[0], f[1])) if k == "struct" else f[1] for f in fields[:4]]
        return "{" + ", ".join(parts) + "}"
    if view.get("kind") in ("grid", "adj"):
        return pretty_type(v.type)
    items = view.get("items") or []
    parts = [str(c[0]) for c in items[:CFG["preview"]]]
    more = ", …" if size and size > len(parts) else ""
    body = "{%s%s}" % (", ".join(parts), more)
    if k == "array":
        et = _strip_ref_type(v.type).target()
        if not is_scalar_type(et) and kind_of_type(et) not in ("pair",):
            return pretty_type(v.type)
        if _is_char(et.strip_typedefs()):
            cp = _char_array_preview(v, size)
            if cp is not None:
                return cp
        return body
    ns = "?" if size is None else str(size)
    return "size=%s %s" % (ns, body)


def window(v, start=0, count=None, row=0, col=0):
    count = CFG["count"] if count is None else count
    v = _strip_ref(v)
    k = kind_of(v)
    out = {"kind": k, "type": pretty_type(v.type), "start": max(0, int(start))}
    n = size_of(v, k) if k not in ("scalar", "pointer", "pair", "struct", "tuple") else None
    out["size"] = n
    if k == "scalar":
        s, num, sen = scalar_item(v)
        out.update({"value": s, "num": num, "inf": sen})
        return out
    if k == "pointer":
        addr = int(v)
        out["value"] = "nullptr" if addr == 0 else "0x%x" % addr
        out["ptrNull"] = (addr == 0)
        if not _pointer_readable(v):
            return out
        tt = _strip_ref_type(v.type).target().strip_typedefs()
        tk = kind_of_type(tt)
        if tk in ("struct", "pair", "tuple"):
            try:
                deref = v.dereference()
                out["fields"] = [[nm, _item_short(val, 1)] for nm, val in items_of(deref, 0, 32, tk)]
            except Exception:
                pass
        elif _is_char(tt):
            cs = _read_c_string(addr, 200)
            if cs is not None:
                out["rawText"] = cs[0]
                out["value"] = '0x%x "%s"%s' % (addr, _escape_str(cs[0][:80]), "…" if (cs[1] or len(cs[0]) > 80) else "")
        else:
            # 标量指针：显式窗口请求时最多读 count 项，遇到不可读内存立即停下
            cells = []
            for _, x in items_of(v, out["start"], min(int(count), 64), "pointer"):
                xx = _strip_ref(x)
                if kind_of(xx) == "scalar":
                    s, num, sen = scalar_item(xx)
                    cells.append([s, num, sen] if sen else [s, num])
                else:
                    cells.append([_item_short(xx, 1)])
            if cells:
                out["items"] = cells
        return out
    if k == "string":
        res = _string_read_raw(v, 400)
        if res is not None:
            raw_s, trunc = res
            out["value"] = '"%s"%s' % (_escape_str(raw_s), "…" if trunc else "")
            out["rawText"] = raw_s[:200]
        else:
            out["value"] = _string_repr(v, 400)
        return out
    if k == "map":
        out["entries"] = [[_item_short(kv[0], 1), _item_short(kv[1], 1)]
                          for _, kv in items_of(v, out["start"], count, k)]
        return out
    if k in ("struct", "tuple", "pair"):
        out["fields"] = [[name, _item_short(val, 1)] for name, val in items_of(v, 0, 32, k)]
        return out
    if k == "bitset":
        ones, set_bits, bits_hex = _bitset_stats(v, n or 0)
        out["onesCount"] = ones
        out["setBits"] = set_bits
        if bits_hex is not None:
            out["bitsHex"] = bits_hex
    its = items_of(v, out["start"], count, k)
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
    row = max(0, int(row))
    col = max(0, int(col))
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
    """邻接表：返回前 nodes 个点的出边 [[to, w?], ...]，支持 int/pair/array/tuple/struct。"""
    nodes = nodes or CFG["graphNodes"]
    start = max(0, int(start))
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
                    w = _strip_ref(x["second"])
                    es.append([int(x["first"]), scalar_item(w)[0] if kind_of(w) == "scalar" else None])
                elif xk == "stdarray":
                    its = items_of(x, 0, 2, "stdarray")
                    if its:
                        to = int(_strip_ref(its[0][1]))
                        w = None
                        if len(its) > 1:
                            wv = _strip_ref(its[1][1])
                            w = scalar_item(wv)[0] if kind_of(wv) == "scalar" else None
                        es.append([to, w])
                elif xk == "tuple":
                    its = items_of(x, 0, 2, "tuple")
                    if its:
                        to = int(_strip_ref(its[0][1]))
                        w = None
                        if len(its) > 1:
                            wv = _strip_ref(its[1][1])
                            w = scalar_item(wv)[0] if kind_of(wv) == "scalar" else None
                        es.append([to, w])
                elif xk == "struct":
                    fs = [f for f in _strip_ref_type(x.type).fields()
                          if hasattr(f, "bitpos") and not getattr(f, "is_base_class", False) and not f.artificial]
                    if fs:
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


def frame_symbols(frame, include_shadowed=False, line=None):
    """当前帧可见的参数和局部变量（内层遮蔽外层；尚未声明到的变量不列出）。"""
    try:
        block = frame.block()
    except RuntimeError:
        return []
    if line is None:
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


_STD_GLOBAL_PREFIXES = ("std::", "__gnu_cxx::", "__gnu_debug::", "__gnu_pbds::", "__pstl::")


def user_globals():
    """用户源文件里定义的全局变量（包含用户自定义 namespace，过滤掉标准库）。"""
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
            nm = s.name
            if nm.startswith("_") or "<" in nm or nm.startswith(_STD_GLOBAL_PREFIXES):
                continue
            if "::" in nm and ("::_" in nm or "lambda" in nm):
                continue
            seen.add(nm)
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

def _parse_sentinel_int(raw):
    name = str(raw).strip()
    mapped = _SENTINEL_NAMES.get(name, name)
    try:
        return int(mapped, 0), name
    except ValueError:
        pass
    if re.match(r"^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$", mapped):
        try:
            d = Decimal(mapped)
            if d == d.to_integral_value():
                return int(d), name
        except (InvalidOperation, ValueError):
            pass
    raise ValueError(name)


def cmd_config(req):
    for k in ("count", "preview", "maxQuery", "graphNodes", "gridRows", "gridCols", "strLimit"):
        if k in req:
            CFG[k] = int(req[k])
    if "sentinels" in req:
        sen = {}
        for s in req["sentinels"]:
            try:
                val, name = _parse_sentinel_int(s)
                sen[val] = name
                if val > 0:
                    sen[-val] = "-" + name
                # 配置 INT_MAX / LLONG_MAX 时自动保留对应的 INT_MIN / LLONG_MIN
                if val == 2147483647:
                    sen[-2147483648] = "INT_MIN"
                elif val == 9223372036854775807:
                    sen[-9223372036854775808] = "LLONG_MIN"
                elif val == 0x3f3f3f3f:
                    sen.setdefault(0x7f7f7f7f, "0x7f7f7f7f")
                    sen.setdefault(-0x7f7f7f7f, "-0x7f7f7f7f")
                    sen.setdefault(-0x3f3f3f40, "memset(0xc0)")
                elif val == 0x3f3f3f3f3f3f3f3f:
                    sen.setdefault(0x7f7f7f7f7f7f7f7f, "0x7f7f7f7f7f7f7f7f")
                    sen.setdefault(-0x7f7f7f7f7f7f7f7f, "-0x7f7f7f7f7f7f7f7f")
                    sen.setdefault(-0x3f3f3f3f3f3f3f40, "memset(0xc0)")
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
    skipped_std = False
    if req.get("skipStd"):
        for cmd in (
            "skip -rfunction ^std::",
            "skip -rfunction ^__gnu_cxx::",
            "skip -rfunction ^__gnu_debug::",
            "skip -rfunction ^__gnu_pbds::",
            "skip -rfunction ^__",
            "skip -gfile */include/c++/*",
            "skip -gfile */bits/*",
        ):
            try:
                gdb.execute(cmd, to_string=True)
            except Exception:
                pass
        skipped_std = True
        loaded.append("skipStd")
    res = {"loaded": loaded, "python": sys.version.split()[0]}
    if skipped_std:
        res["skippedStd"] = True
    return res


def cmd_snapshot(req):
    level = req.get("frame", 0)
    want_globals = req.get("globals", True)
    f = frame_at(level)
    sal = f.find_sal()
    res = {"frame": {"func": f.name(), "line": sal.line,
                     "file": os.path.basename(sal.symtab.filename) if sal.symtab else None},
           "locals": [], "globals": []}
    for sym in frame_symbols(f, line=sal.line):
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
            if clean_name(s.name) == root or s.name == root:
                v = _sym_value(s, f)
                break
    if v is None:
        v = resolve_expr(root)
    return nav(v, req.get("path", []))


def cmd_children(req):
    v = _strip_ref(_resolve_root(req))
    k = kind_of(v)
    start = max(0, int(req.get("start", 0)))
    count = int(req.get("count", CFG["count"]))
    out = []
    if k == "pointer":
        if _pointer_readable(v):
            tt = _strip_ref_type(v.type).target().strip_typedefs()
            tk = kind_of_type(tt)
            if tk in ("struct", "pair", "tuple"):
                deref = v.dereference()
                for name, x in items_of(deref, start, count, tk):
                    if isinstance(x, gdb.Value):
                        m = meta(name, x)
                    else:
                        val_s = ("true" if x else "false") if isinstance(x, bool) else str(x)
                        m = {"name": name, "value": val_s, "kind": "scalar", "expandable": False, "type": ""}
                    m["step"] = ["f", name]
                    out.append(m)
            else:
                for i, (name, x) in enumerate(items_of(v, start, min(count, 16), "pointer")):
                    m = meta(name, x)
                    m["step"] = ["i", start + i]
                    out.append(m)
        return {"kind": k, "size": None, "children": out}
    if k == "map":
        for i, (_, kv) in enumerate(items_of(v, start, count, k)):
            key, val = kv
            if isinstance(val, gdb.Value):
                m = meta("[%s]" % _item_short(key, 1), val)
            else:
                val_s = ("true" if val else "false") if isinstance(val, bool) else str(val)
                m = {"name": "[%s]" % _item_short(key, 1), "value": val_s, "kind": "scalar", "expandable": False}
            m["step"] = ["m", start + i]
            out.append(m)
    else:
        for i, (name, x) in enumerate(items_of(v, start, count, k)):
            if isinstance(x, gdb.Value):
                m = meta(name, x)
            else:
                val_s = ("true" if x else "false") if isinstance(x, bool) else str(x)
                m = {"name": name, "value": val_s, "kind": "scalar", "expandable": False, "type": ""}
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
    """面板一次性快照：避免 summary 与 window/grid/adj 对同一容器重复读取。"""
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
        cname = clean_name(sym.name)
        vk = kind_of(_strip_ref(v))
        need_view = vk not in ("scalar", "pointer")
        m = meta(cname, v, skip_summary=need_view)
        m["scope"] = scope
        if scope == "local" and sym.is_argument:
            m["arg"] = True
        k = m["kind"]
        key = scope + ":" + cname
        shape = shapes.get(key) or m.get("shape") or "list"
        try:
            if k == "pointer":
                if m.get("expandable"):
                    tt = _strip_ref_type(_strip_ref(v).type).target().strip_typedefs()
                    if kind_of_type(tt) in ("struct", "pair", "tuple"):
                        m["view"] = window(v, 0, 1)
                        m["viewShape"] = "list"
            elif k != "scalar":
                can_grid = m.get("shape") == "grid"
                can_adj = m.get("shape") == "adj" or m.get("shape2") == "adj"
                if shape == "grid" and can_grid:
                    off = offsets.get(key) or [0, 0]
                    m["view"] = grid(v, int(off[0]), int(off[1]))
                elif shape == "adj" and can_adj:
                    off_v = offsets.get(key) or 0
                    m["view"] = adjacency(v, None, int(off_v) if not isinstance(off_v, list) else 0)
                else:
                    off = offsets.get(key) or 0
                    if isinstance(off, list):
                        off = off[0]
                    m["view"] = window(v, int(off), count)
                m["viewShape"] = m["view"]["kind"] if m["view"]["kind"] in ("grid", "adj") else "list"
                m["value"] = _summary_from_view(_strip_ref(v), k, m.get("size"), m["view"])
        except Exception as e:  # noqa
            m["viewError"] = str(e)
            if not m.get("value"):
                m["value"] = "<%s>" % e
        res["vars"].append(m)

    for sym in frame_symbols(f, line=sal.line):
        one("local", sym)
    for sym in user_globals():
        one("global", sym)
    return res


# ---------------------------------------------------------------- 表达式、安全求值与查询

_POSTFIX_BASE_RE = re.compile(r"^\s*((?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*")


def _split_postfix(expr):
    """把 ::a[i][j].first 或 p->ch[0] 拆成 ('::a', [('[', 'i'), ('[', 'j'), ('.', 'first')])；失败返回 None。"""
    m = _POSTFIX_BASE_RE.match(expr)
    if not m:
        return None
    base = m.group(1)
    rest = expr[m.end():]
    ops = []
    i = 0
    n = len(rest)
    while i < n:
        c = rest[i]
        if c.isspace():
            i += 1
            continue
        if c == "[":
            depth = 1
            j = i + 1
            quote = None
            while j < n and depth:
                ch = rest[j]
                if quote:
                    if ch == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if ch == quote:
                        quote = None
                else:
                    if ch in ('"', "'"):
                        quote = ch
                    elif ch == "[":
                        depth += 1
                    elif ch == "]":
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
        elif rest[i:i + 2] == "->":
            m2 = re.match(r"->\s*([A-Za-z_]\w*)", rest[i:])
            if not m2:
                return None
            ops.append(("->", m2.group(1)))
            i += m2.end()
        else:
            return None
    return base, ops


def _lookup_base_symbol(base):
    """无副作用解析变量名（支持 ::global、namespace::var 与当前帧局部优先）。"""
    f = gdb.selected_frame()
    if base.startswith("::"):
        target = base[2:]
        for s in user_globals():
            if clean_name(s.name) == target or s.name == target:
                val = _sym_value(s, f)
                if val is not None:
                    return val
        sym = gdb.lookup_global_symbol(target)
        if sym is not None:
            return _sym_value(sym, f)
        return gdb.parse_and_eval(base)
    if "::" not in base:
        for s in frame_symbols(f):
            if clean_name(s.name) == base or s.name == base:
                val = _sym_value(s, f)
                if val is not None:
                    return val
    for s in user_globals():
        if clean_name(s.name) == base or s.name == base:
            val = _sym_value(s, f)
            if val is not None:
                return val
    return gdb.parse_and_eval(base)


def _eval_key_target(arg):
    """求值 map 下标键：支持整数字面量、浮点、字符串字面量、字符、变量/表达式。"""
    s = arg.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        return "str", s[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    if len(s) >= 3 and s[0] == "'" and s[-1] == "'":
        ch = s[1:-1]
        if len(ch) == 1:
            return "int", ord(ch)
    if re.match(r"^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$", s):
        return "int", int(s, 0)
    if re.match(r"^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$", s):
        return "flt", float(s)
    v = _strip_ref(resolve_expr(s))
    vk = kind_of(v)
    if vk == "string":
        res = _string_read_raw(v, 4096)
        return "str", (res[0] if res is not None else _string_repr(v, 4096))
    if vk == "scalar":
        t = _strip_ref_type(v.type)
        if t.code == gdb.TYPE_CODE_FLT:
            return "flt", float(v)
        return "int", int(v)
    return "short", _item_short(v, 1)


def _key_cmp_val(gdb_key, ktype, ktarget):
    """把容器里的键 gdb.Value 与目标键比较，返回 -1 / 0 / 1 或 None（不可排序比较）。"""
    gk = _strip_ref(gdb_key)
    gkind = kind_of(gk)
    if ktype == "int" and gkind == "scalar":
        gv = int(gk)
        return -1 if gv < ktarget else (1 if gv > ktarget else 0)
    if ktype == "flt" and gkind == "scalar":
        gv = float(gk)
        return -1 if gv < ktarget else (1 if gv > ktarget else 0)
    if ktype == "str" and gkind == "string":
        res = _string_read_raw(gk, 4096)
        if res is not None:
            gs = res[0]
            return -1 if gs < ktarget else (1 if gs > ktarget else 0)
    if ktype == "short":
        return 0 if _item_short(gk, 1) == ktarget else None
    return None


def _rbtree_find_map(v, ktype, ktarget):
    """对默认 std::less / std::greater 排序的 std::map 执行 O(log N) 只读查找，绝不插入新键。"""
    n = _rbtree_size(v)
    if n is None or n == 0:
        return None
    t = _strip_ref_type(v.type)
    try:
        cmp_s = str(t.template_argument(2).strip_typedefs())
    except Exception:
        cmp_s = ""
    if "less<" in cmp_s:
        direction = 1
    elif "greater<" in cmp_s:
        direction = -1
    else:
        direction = 0
    if direction == 0 or ktype not in ("int", "flt", "str"):
        return False  # 自定义比较器，交由线性只读扫描
    node_ptr_t = _rbtree_node_type(v)
    if node_ptr_t is None:
        return False
    val_t = v["_M_t"].type.strip_typedefs().template_argument(1)
    cur = v["_M_t"]["_M_impl"]["_M_header"]["_M_parent"]
    visited = set()
    steps = 0
    while int(cur) != 0 and steps < _MAX_TREE_DEPTH:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in visited:
            break
        visited.add(addr)
        nd = cur.cast(node_ptr_t).dereference()
        kv = _rbtree_node_val(nd, val_t)
        c = _key_cmp_val(kv["first"], ktype, ktarget)
        if c is None:
            return False
        if c == 0:
            return kv["second"]
        go_right = (c < 0) if direction > 0 else (c > 0)
        cur = nd["_M_right"] if go_right else nd["_M_left"]
        steps += 1
    return None


def _pbds_tree_find_map(v, ktype, ktarget):
    """对 __gnu_pbds::tree (map) 执行 O(log N) 只读查找。"""
    n = _pbds_tree_size(v)
    if n is None or n == 0:
        return None
    t = _strip_ref_type(v.type)
    try:
        cmp_s = str(t.template_argument(2).strip_typedefs())
    except Exception:
        cmp_s = ""
    if "less<" in cmp_s:
        direction = 1
    elif "greater<" in cmp_s:
        direction = -1
    else:
        return False
    if ktype not in ("int", "flt", "str"):
        return False
    head = v["m_p_head"]
    cur = head.dereference()["m_p_parent"]
    visited = set()
    steps = 0
    while int(cur) != 0 and steps < _MAX_TREE_DEPTH:
        addr = int(cur)
        if not _ptr_sane(addr) or addr in visited:
            break
        visited.add(addr)
        nd = cur.dereference()
        kv = nd["m_value"]
        c = _key_cmp_val(kv["first"], ktype, ktarget)
        if c is None:
            return False
        if c == 0:
            return kv["second"]
        go_right = (c < 0) if direction > 0 else (c > 0)
        cur = nd["m_p_right"] if go_right else nd["m_p_left"]
        steps += 1
    return None


def _map_lookup_readonly(v, arg):
    """纯只读 map 查找（std::map / unordered_map / pbds），绝不调用 C++ operator[]。"""
    ktype, ktarget = _eval_key_target(arg)
    t = _strip_ref_type(v.type)
    # 1. 有序 RB-tree O(log N) 查找
    if _is_std_rbtree(t):
        hit = _rbtree_find_map(v, ktype, ktarget)
        if hit is not False:
            if hit is None:
                raise KeyError("map 中没有键 %s" % arg.strip())
            return hit
    elif _is_pbds_tree(t):
        hit = _pbds_tree_find_map(v, ktype, ktarget)
        if hit is not False:
            if hit is None:
                raise KeyError("map 中没有键 %s" % arg.strip())
            return hit
    # 2. 惰性流式扫描（unordered_map / pbds hash / 自定义 comparator map，带数量保护）
    n = size_of(v, "map") or 0
    scan_cap = min(n, 200000)
    step = 256
    for off in range(0, scan_cap, step):
        batch = items_of(v, off, min(step, scan_cap - off), "map")
        if not batch:
            break
        for _, kv in batch:
            c = _key_cmp_val(kv[0], ktype, ktarget)
            if c == 0:
                return kv[1]
            if c is None and _item_short(kv[0], 1) == arg.strip():
                return kv[1]
    raise KeyError("map 中没有键 %s" % arg.strip())


def _int_of(expr):
    expr = expr.strip()
    if re.match(r"^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$", expr):
        return int(expr, 0)
    return int(_strip_ref(resolve_expr(expr)))


def resolve_expr(expr):
    """优先使用无副作用的 Python 容器导航（避免 mp[k] 静默插入），复杂 C++ 表达式再用 GDB 求值。"""
    expr = expr.strip()
    sp = _split_postfix(expr)
    if sp:
        base, ops = sp
        if not ops:
            return _lookup_base_symbol(base)
        try:
            v = _lookup_base_symbol(base)
            can_pure = True
            for op, arg in ops:
                v = _strip_ref(v)
                k = kind_of(v)
                if op == "[":
                    if k == "map":
                        v = _map_lookup_readonly(v, arg)
                    elif k in ("array", "vector", "stdarray", "seq", "string", "bitset", "pointer", "tuple"):
                        idx = _int_of(arg)
                        v = nav(v, [["i", idx]])
                    else:
                        can_pure = False
                        break
                elif op == "->":
                    v = nav(v, [["f", arg]])
                else:  # "."
                    if k in ("pair", "struct", "tuple"):
                        v = nav(v, [["f", arg]])
                    else:
                        can_pure = False
                        break
            if can_pure:
                return v
        except (KeyError, IndexError):
            raise
        except Exception:
            pass
    return gdb.parse_and_eval(expr)


def _check_no_side_effects(expr):
    """拦截查询表达式中的自增/自减/赋值/任意函数调用，防止修改程序状态。"""
    # 去掉字符串与字符字面量后再检查
    cleaned = re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '""', expr)
    if "++" in cleaned or "--" in cleaned:
        raise ValueError("查询表达式不能包含自增或自减（避免修改程序状态）")
    if re.search(r"(?<![=!<>+\-*/%&|^])=(?!=)|[+\-*/%&|^]=|<<=|>>=", cleaned):
        raise ValueError("查询表达式不能包含赋值运算符（请用变量面板修改变量）")
    # 拦截任意函数调用（允许安全查询名和常见容器只读方法，外层 cmd_eval 已先匹配顶层查询）
    for m in re.finditer(r"([A-Za-z_]\w*)\s*\(", cleaned):
        fn = m.group(1)
        if fn not in ("count", "sum", "max", "min", "find", "size", "empty", "top", "front", "back",
                      "sizeof", "abs", "llabs", "int", "long", "double", "float", "bool", "char"):
            raise ValueError("查询表达式默认禁止调用函数 %s()（避免副作用）" % fn)


def _struct_fmt(t):
    t = _strip_ref_type(t).unqualified()
    c = t.code
    s = t.sizeof
    if c == gdb.TYPE_CODE_FLT:
        return {4: "f", 8: "d"}.get(s)
    if c == gdb.TYPE_CODE_BOOL:
        return "?" if s == 1 else None
    if s == 16 and c == gdb.TYPE_CODE_INT:
        return "__int128_s" if _type_is_signed(t) else "__int128_u"
    signed = _type_is_signed(t)
    m = {1: "b", 2: "h", 4: "i", 8: "q"}.get(s)
    if m is None:
        return None
    return m if signed else m.upper()


def _type_is_signed(t):
    t = _strip_ref_type(t).unqualified()
    if hasattr(t, "is_signed"):
        try:
            return bool(t.is_signed)
        except Exception:
            pass
    ts = str(t)
    if "unsigned" in ts or ts in ("bool", "char8_t", "char16_t", "char32_t"):
        return False
    return True


def _unpack_int128_chunk(raw_bytes, signed):
    cnt = len(raw_bytes) // 16
    vals = struct.unpack("<%dQ" % (cnt * 2), raw_bytes)
    out = []
    if signed:
        sign_bit = 1 << 127
        mod = 1 << 128
        for i in range(0, len(vals), 2):
            x = vals[i] | (vals[i + 1] << 64)
            if x >= sign_bit:
                x -= mod
            out.append(x)
    else:
        for i in range(0, len(vals), 2):
            out.append(vals[i] | (vals[i + 1] << 64))
    return out


def _iter_number_chunks(v, start=0, end=None):
    """流式产生 Python 数值序列块（memoryview 或 list），大数组保持 O(1) 内存。"""
    v = _strip_ref(v)
    k = kind_of(v)
    if start < 0:
        raise IndexError("区间左端不能为负数: %d" % start)
    if k == "stdarray":
        n = size_of(v, k)
        if not n:
            return
        for chunk in _iter_number_chunks(v["_M_elems"], start, min(n, end) if end is not None else n):
            yield chunk
        return
    if k in ("heap", "stack", "queue"):
        for chunk in _iter_number_chunks(v["c"], start, end):
            yield chunk
        return
    if k == "pointer":
        if end is None:
            return
        if end <= start:
            return
        addr = int(v)
        if not _ptr_sane(addr):
            raise ValueError("空指针无法读取区间")
        et = _strip_ref_type(v.type).target().strip_typedefs().unqualified()
        fmt = _struct_fmt(et) if is_scalar_type(et) else None
        if fmt:
            inf = gdb.selected_inferior()
            esz = et.sizeof
            pos = start
            while pos < end:
                cnt = min(_CHUNK_ELEMS, end - pos)
                raw = inf.read_memory(addr + pos * esz, cnt * esz).tobytes()
                if fmt in ("__int128_s", "__int128_u"):
                    yield _unpack_int128_chunk(raw, fmt == "__int128_s")
                else:
                    yield memoryview(raw).cast(fmt)
                pos += cnt
            return
        for pos in range(start, end, 256):
            cnt = min(256, end - pos)
            out = []
            for _, x in items_of(v, pos, cnt, "pointer"):
                x = _strip_ref(x)
                out.append(float(x) if _strip_ref_type(x.type).code == gdb.TYPE_CODE_FLT else int(x))
            if out:
                yield out
        return

    n = size_of(v, k)
    if n is None or n <= 0:
        return
    end = n if end is None else min(end, n)
    if end <= start:
        return

    et = None
    base_addr = None
    t = _strip_ref_type(v.type)
    if k == "array":
        et = t.target().strip_typedefs().unqualified()
        base_addr = int(v[0].address)
    elif k == "vector":
        b = _vector_bounds(v)
        if b is None:
            return
        et = t.template_argument(0).strip_typedefs().unqualified()
        base_addr = int(b[0])
    elif k == "seq" and _is_std_span(t):
        info = _span_info(v)
        if info is None:
            return
        et = t.template_argument(0).strip_typedefs().unqualified()
        base_addr = int(info[0])
    elif k == "seq" and _is_std_valarray(t):
        info = _valarray_info(v)
        if info is None:
            return
        et = t.template_argument(0).strip_typedefs().unqualified()
        base_addr = int(info[0])

    if et is not None and base_addr is not None and is_scalar_type(et):
        fmt = _struct_fmt(et)
        if fmt:
            inf = gdb.selected_inferior()
            esz = et.sizeof
            pos = start
            while pos < end:
                cnt = min(_CHUNK_ELEMS, end - pos)
                raw = inf.read_memory(base_addr + pos * esz, cnt * esz).tobytes()
                if fmt in ("__int128_s", "__int128_u"):
                    yield _unpack_int128_chunk(raw, fmt == "__int128_s")
                else:
                    yield memoryview(raw).cast(fmt)
                pos += cnt
            return

    # std::deque 分块整块读内存（按 512 字节桶批量读）
    if k == "seq" and _is_std_deque(t):
        info = _deque_info(v)
        if info is None:
            return
        s, _, buf, _ = info
        et = t.template_argument(0).strip_typedefs().unqualified()
        fmt = _struct_fmt(et) if is_scalar_type(et) else None
        if fmt:
            inf = gdb.selected_inferior()
            esz = et.sizeof
            cur_off = int(s["_M_cur"] - s["_M_first"])
            pos = start
            while pos < end:
                tot = cur_off + pos
                node_idx = tot // buf
                in_buf = tot % buf
                take = min(buf - in_buf, end - pos)
                node_addr = int((s["_M_node"] + node_idx).dereference())
                raw = inf.read_memory(node_addr + in_buf * esz, take * esz).tobytes()
                if fmt in ("__int128_s", "__int128_u"):
                    yield _unpack_int128_chunk(raw, fmt == "__int128_s")
                else:
                    yield memoryview(raw).cast(fmt)
                pos += take
            return

    # bitset 与 vector<bool> 分块位解压
    if k == "bitset":
        pos = start
        while pos < end:
            cnt = min(_CHUNK_ELEMS, end - pos)
            yield [b for _, b in _bitset_slice(v, pos, cnt, n)]
            pos += cnt
        return
    if k == "seq" and _is_std_vector_bool(t):
        pos = start
        while pos < end:
            cnt = min(_CHUNK_ELEMS, end - pos)
            yield [1 if b else 0 for _, b in _vbool_slice(v, pos, cnt)]
            pos += cnt
        return

    # 通用兜底分块遍历
    pos = start
    while pos < end:
        cnt = min(1024, end - pos)
        batch = items_of(v, pos, cnt, k)
        if not batch:
            break
        out = []
        for _, x in batch:
            if isinstance(x, gdb.Value):
                x = _strip_ref(x)
                out.append(float(x) if _strip_ref_type(x.type).code == gdb.TYPE_CODE_FLT else int(x))
            elif isinstance(x, bool):
                out.append(1 if x else 0)
            else:
                out.append(x)
        yield out
        pos += len(batch)


def _numbers(v, start=0, end=None):
    """兼容接口：把数组/容器 [start, end) 取成 Python 数字列表。"""
    out = []
    for chunk in _iter_number_chunks(v, start, end):
        out.extend(chunk)
    return out


def _bit_packed_range(v, k, start, end):
    """若 v 是 bitset 或 vector<bool>，一次 read_memory 返回 (raw_bytes, bit_offset, bit_len)，否则 None。"""
    t = _strip_ref_type(v.type)
    if k == "bitset":
        n = size_of(v, k)
        if not n or start >= n:
            return b"", 0, 0
        end = n if end is None else min(end, n)
        if end <= start:
            return b"", 0, 0
        try:
            words = v["_M_w"]
            addr = int(words.address) if words.address is not None else None
        except Exception:
            return None
        if addr is None or not _ptr_sane(addr):
            return None
        b0 = start // 8
        b1 = (end - 1) // 8 + 1
        raw = gdb.selected_inferior().read_memory(addr + b0, b1 - b0).tobytes()
        return raw, start & 7, end - start
    if k == "seq" and _is_std_vector_bool(t):
        b = _vbool_bounds(v)
        if b is None:
            return None
        sp, so, n, _ = b
        if start >= n:
            return b"", 0, 0
        end = n if end is None else min(end, n)
        if end <= start:
            return b"", 0, 0
        bit_lo = so + start
        bit_hi = so + end
        b0 = bit_lo // 8
        b1 = (bit_hi - 1) // 8 + 1
        raw = gdb.selected_inferior().read_memory(int(sp) + b0, b1 - b0).tobytes()
        return raw, bit_lo & 7, end - start
    return None


def _bit_packed_popcount(raw, bit_off, bit_len):
    if bit_len <= 0:
        return 0
    if len(raw) == 1:
        mask = ((1 << bit_len) - 1) << bit_off
        return _POPCOUNT[raw[0] & mask]
    first = raw[0] & (0xFF << bit_off & 0xFF)
    last_bits = (bit_off + bit_len) & 7
    last = raw[-1] & ((1 << last_bits) - 1) if last_bits else raw[-1]
    mid = _bytes_popcount(raw[1:-1]) if len(raw) > 2 else 0
    return _POPCOUNT[first] + mid + _POPCOUNT[last]


def _bit_packed_find(raw, bit_off, bit_len, want_bit):
    if bit_len <= 0:
        return -1
    for i in range(bit_len):
        pos = bit_off + i
        if ((raw[pos >> 3] >> (pos & 7)) & 1) == want_bit:
            return i
    return -1


# ---------------------------------------------------------------- 平衡括号查询解析器

def _match_top_call(expr, names):
    """若 expr 整体是 name(...) 且最外层右括号恰好在末尾，返回 (name, inner)，否则 None。"""
    m = re.match(r"^([A-Za-z_]\w*)\s*\(", expr)
    if not m or m.group(1) not in names:
        return None
    start = m.end() - 1
    depth = 0
    quote = None
    i = start
    n = len(expr)
    while i < n:
        ch = expr[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
        else:
            if ch in ('"', "'"):
                quote = ch
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    if expr[i + 1:].strip() == "":
                        return m.group(1), expr[start + 1:i]
                    return None
        i += 1
    return None


def _split_top_level(s, sep):
    """按顶层分隔符 sep 切分，忽略括号与引号内部。"""
    parts = []
    cur = []
    dp = db = dc = 0
    quote = None
    i = 0
    n = len(s)
    slen = len(sep)
    while i < n:
        ch = s[i]
        if quote:
            cur.append(ch)
            if ch == "\\" and i + 1 < n:
                i += 1
                cur.append(s[i])
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            cur.append(ch)
            i += 1
            continue
        if dp == 0 and db == 0 and dc == 0 and s[i:i + slen] == sep:
            parts.append("".join(cur))
            cur = []
            i += slen
            continue
        if ch == "(":
            dp += 1
        elif ch == ")":
            dp -= 1
        elif ch == "[":
            db += 1
        elif ch == "]":
            db -= 1
        elif ch == "{":
            dc += 1
        elif ch == "}":
            dc -= 1
        cur.append(ch)
        i += 1
    parts.append("".join(cur))
    return parts


def _split_top_cmp(s):
    """在顶层（括号外）查找比较运算符，返回 (lhs, op, rhs) 或 None。"""
    dp = db = dc = 0
    quote = None
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            continue
        if ch == "(":
            dp += 1
        elif ch == ")":
            dp -= 1
        elif ch == "[":
            db += 1
        elif ch == "]":
            db -= 1
        elif ch == "{":
            dc += 1
        elif ch == "}":
            dc -= 1
        elif dp == 0 and db == 0 and dc == 0:
            two = s[i:i + 2]
            if two in ("==", "!=", "<=", ">="):
                return s[:i].strip(), two, s[i + 2:].strip()
            if ch in ("<", ">") and s[i:i + 2] not in ("<<", ">>") and (i == 0 or s[i - 1] not in ("<", ">", "-")):
                return s[:i].strip(), ch, s[i + 1:].strip()
        i += 1
    return None


def _parse_range_expr(text):
    """解析 'base[lo..hi]'（支持嵌套方括号如 dp[l[i]..r[i]]），返回 (base, lo_str, hi_str) 或 None。"""
    s = text.strip()
    if not s.endswith("]"):
        return None
    depth = 0
    quote = None
    open_idx = -1
    for i in range(len(s) - 1, -1, -1):
        ch = s[i]
        if quote:
            if ch == quote and (i == 0 or s[i - 1] != "\\"):
                quote = None
            continue
        if ch in ('"', "'"):
            quote = ch
            continue
        if ch == "]":
            depth += 1
        elif ch == "[":
            depth -= 1
            if depth == 0:
                open_idx = i
                break
    if open_idx <= 0:
        return None
    inner = s[open_idx + 1:-1]
    parts = _split_top_level(inner, "..")
    if len(parts) != 2 or not parts[0].strip() or not parts[1].strip():
        return None
    return s[:open_idx].strip(), parts[0].strip(), parts[1].strip()


def _match_top_method(expr):
    """仅当整条表达式是单一后缀对象调用 .size()/.empty()/.top()/.front()/.back() 时匹配。"""
    m = re.match(r"^(.*)\.(size|empty|top|front|back)\s*\(\s*\)\s*$", expr)
    if not m:
        return None
    prefix = m.group(1).strip()
    if not prefix:
        return None
    # 检查 prefix 顶层不能包含二元运算符（避免劫持 a.size() + b.size() / st.top() == x）
    dp = db = dc = 0
    quote = None
    i = 0
    n = len(prefix)
    while i < n:
        ch = prefix[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            continue
        if ch == "(":
            dp += 1
        elif ch == ")":
            dp -= 1
        elif ch == "[":
            db += 1
        elif ch == "]":
            db -= 1
        elif ch == "{":
            dc += 1
        elif ch == "}":
            dc -= 1
        elif dp == 0 and db == 0 and dc == 0:
            if ch in "+-*/%&|^=<>!?,;":
                # 允许 -> 和前置 :: 以外的运算符一律不匹配
                if prefix[i:i + 2] == "->":
                    i += 2
                    continue
                return None
        i += 1
    return prefix, m.group(2)


_CMP = {"==": lambda a, b: a == b, "!=": lambda a, b: a != b, "<": lambda a, b: a < b,
        "<=": lambda a, b: a <= b, ">": lambda a, b: a > b, ">=": lambda a, b: a >= b}


def _range_target(text):
    """'a[l..r]' -> (value, l, r+1, explicit_range)；'a' -> (value, 0, size, False)"""
    parsed = _parse_range_expr(text)
    if parsed:
        base_s, lo_s, hi_s = parsed
        v = resolve_expr(base_s)
        lo, hi = _int_of(lo_s), _int_of(hi_s)
        if lo < 0:
            raise IndexError("区间左端不能为负数: %d" % lo)
        if hi < lo:
            raise ValueError("区间右端小于左端")
        return v, lo, hi + 1, True
    v = resolve_expr(text)
    return v, 0, size_of(v), False


def _rhs_value(text):
    text = text.strip()
    up = text.upper()
    if up in ("INF", "+INF", "∞", "+∞"):
        return "+INF"
    if up in ("-INF", "-∞"):
        return "-INF"
    if re.match(r"^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$", text):
        return int(text, 0)
    if re.match(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+)[eE][+-]?\d+$|^[+-]?(?:\d+\.\d*|\.\d+)$", text):
        f = float(text)
        return int(f) if f.is_integer() and abs(f) < (1 << 53) and "." not in text else f
    v = _strip_ref(resolve_expr(text))
    return float(v) if _strip_ref_type(v.type).code == gdb.TYPE_CODE_FLT else int(v)


def _cmp_pred(op, rhs):
    if rhs in ("+INF", "-INF"):
        sen = CFG["sentinels"]
        is_pos = (rhs == "+INF")
        def _is_inf(x):
            if isinstance(x, float):
                return math.isinf(x) and (x > 0 if is_pos else x < 0)
            return (x in sen) and (x > 0 if is_pos else x < 0)
        if op == "==":
            return _is_inf
        if op == "!=":
            return lambda x: not _is_inf(x)
        raise ValueError("INF 只能和 == 或 != 一起用")
    f = _CMP[op]
    return lambda x: f(x, rhs)


def _rbtree_extreme(v, want_max):
    """O(1) 获取 std::set / std::multiset 最小/最大值。"""
    n = _rbtree_size(v)
    if not n:
        return None
    node_ptr_t = _rbtree_node_type(v)
    if node_ptr_t is None:
        return None
    val_t = v["_M_t"].type.strip_typedefs().template_argument(1)
    hdr = v["_M_t"]["_M_impl"]["_M_header"]
    t = _strip_ref_type(v.type)
    cmp_s = str(t.template_argument(1).strip_typedefs()) if len(str(t)) else ""
    is_greater = "greater<" in cmp_s
    pick_right = (want_max and not is_greater) or (not want_max and is_greater)
    node = hdr["_M_right"] if pick_right else hdr["_M_left"]
    if not _ptr_sane(int(node)):
        return None
    nv = _rbtree_node_val(node.cast(node_ptr_t).dereference(), val_t)
    nv = _strip_ref(nv)
    val = float(nv) if _strip_ref_type(nv.type).code == gdb.TYPE_CODE_FLT else int(nv)
    return val, (n - 1 if pick_right else 0)


_METHOD_SUB_RE = re.compile(
    r"((?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*(?:\s*(?:\[[^\[\]]+\]|\.[A-Za-z_]\w*|->[A-Za-z_]\w*))*)"
    r"\s*\.\s*(size|empty|top|front|back)\s*\(\s*\)"
)


def _eval_container_method(v, op):
    v = _strip_ref(v)
    k = kind_of(v)
    n = size_of(v, k)
    if op == "size":
        return n
    if op == "empty":
        return 1 if not n else 0
    if not n:
        raise ValueError("容器为空，%s() 没有意义" % op)
    if (op == "top" and k == "stack") or op == "back":
        return items_of(v, n - 1, 1, k)[0][1]
    return items_of(v, 0, 1, k)[0][1]


def _expand_container_methods(expr):
    """在复合表达式中把 obj.size()/empty()/top()/front()/back() 替换为只读标量结果，避免调用内联 C++ 方法。"""
    if "." not in expr or "(" not in expr:
        return expr
    def repl(m):
        try:
            v = resolve_expr(m.group(1))
            val = _eval_container_method(v, m.group(2))
            if isinstance(val, gdb.Value):
                val = _strip_ref(val)
                if kind_of(val) != "scalar":
                    return m.group(0)
                t = _strip_ref_type(val.type)
                return repr(float(val)) if t.code == gdb.TYPE_CODE_FLT else str(int(val))
            if isinstance(val, bool):
                return "1" if val else "0"
            if isinstance(val, int):
                return str(val)
        except Exception:
            pass
        return m.group(0)
    return _METHOD_SUB_RE.sub(repl, expr)


def cmd_eval(req):
    f = frame_at(req.get("frame", 0))
    f.select()
    e = req["expr"].strip()
    limit = CFG["maxQuery"]

    call = _match_top_call(e, ("count", "sum", "max", "min"))
    if call:
        fn, inner = call
        # 区分 C++ max(a, b) / min(x, y) 标量多参 vs 容器聚合 max(a) / max(a[l..r])
        args = _split_top_level(inner, ",")
        if fn in ("max", "min") and len(args) >= 2:
            vals = [_rhs_value(a) for a in args]
            best_v = max(vals) if fn == "max" else min(vals)
            shown = ("∞" if best_v > 0 else "-∞") if best_v in CFG["sentinels"] else str(best_v)
            return {"text": shown, "kind": "scalar"}
        pred = None
        op_s = None
        rhs_v = None
        target = inner
        if fn == "count":
            mc = _split_top_cmp(inner)
            if mc:
                target, op_s, rhs_raw = mc
                rhs_v = _rhs_value(rhs_raw)
                pred = _cmp_pred(op_s, rhs_v)
        v, lo, hi, explicit = _range_target(target)
        v = _strip_ref(v)
        k = kind_of(v)
        # bitset / vector<bool> O(N/8) 快速路径
        bp = _bit_packed_range(v, k, lo, hi)
        if bp is not None:
            raw, boff, blen = bp
            if fn == "count":
                if pred is None:
                    return {"text": "%d" % blen, "kind": "scalar"}
                ones = _bit_packed_popcount(raw, boff, blen)
                if op_s == "==" and rhs_v in (1, True):
                    c = ones
                elif op_s == "==" and rhs_v in (0, False):
                    c = blen - ones
                elif op_s == "!=" and rhs_v in (0, False):
                    c = ones
                elif op_s == "!=" and rhs_v in (1, True):
                    c = blen - ones
                else:
                    c = (ones if pred(1) else 0) + ((blen - ones) if pred(0) else 0)
                return {"text": "%d" % c, "kind": "scalar"}
            if blen == 0:
                return {"text": "区间为空", "kind": "scalar"}
            if fn == "sum":
                return {"text": str(_bit_packed_popcount(raw, boff, blen)), "kind": "scalar"}
            want = 1 if fn == "max" else 0
            idx = _bit_packed_find(raw, boff, blen, want)
            if idx >= 0:
                return {"text": "%d（下标 %d）" % (want, lo + idx), "kind": "scalar"}
            return {"text": "%d（下标 %d）" % (1 - want, lo), "kind": "scalar"}

        # set/multiset 与 priority_queue O(1) 极值快速路径
        if fn in ("max", "min") and not explicit:
            if k == "set" and _is_std_rbtree(v.type):
                ext = _rbtree_extreme(v, fn == "max")
                if ext is not None:
                    val, idx = ext
                    shown = ("∞" if val > 0 else "-∞") if val in CFG["sentinels"] else str(val)
                    return {"text": "%s（下标 %d）" % (shown, idx), "kind": "scalar"}
            if k == "heap":
                ho = _heap_order(v.type)
                if (fn == "max" and ho == "max") or (fn == "min" and ho == "min"):
                    n = size_of(v, k)
                    if n:
                        x = _strip_ref(items_of(v, 0, 1, k)[0][1])
                        val = float(x) if _strip_ref_type(x.type).code == gdb.TYPE_CODE_FLT else int(x)
                        shown = ("∞" if val > 0 else "-∞") if val in CFG["sentinels"] else str(val)
                        return {"text": "%s（下标 0）" % shown, "kind": "scalar"}

        # 流式分块聚合
        if fn == "count":
            total = 0
            for chunk in _iter_number_chunks(v, lo, hi):
                if pred is None:
                    total += len(chunk)
                else:
                    total += sum(1 for x in chunk if pred(x))
            return {"text": "%d" % total, "kind": "scalar"}
        if fn == "sum":
            total = 0
            seen_any = False
            for chunk in _iter_number_chunks(v, lo, hi):
                if len(chunk):
                    seen_any = True
                    total += sum(chunk)
            if not seen_any:
                return {"text": "区间为空", "kind": "scalar"}
            return {"text": str(total), "kind": "scalar"}
        best_val = None
        best_idx = -1
        offset = lo
        is_max = (fn == "max")
        for chunk in _iter_number_chunks(v, lo, hi):
            clen = len(chunk)
            if clen == 0:
                continue
            cval = max(chunk) if is_max else min(chunk)
            if best_val is None or (cval > best_val if is_max else cval < best_val):
                best_val = cval
                # 在当前块内定位首次出现的下标
                for j, x in enumerate(chunk):
                    if x == cval:
                        best_idx = offset + j
                        break
            offset += clen
        if best_val is None:
            return {"text": "区间为空", "kind": "scalar"}
        if isinstance(best_val, float) and not math.isfinite(best_val):
            shown = "NaN" if math.isnan(best_val) else ("∞" if best_val > 0 else "-∞")
        else:
            shown = ("∞" if best_val > 0 else "-∞") if best_val in CFG["sentinels"] else str(best_val)
        return {"text": "%s（下标 %d）" % (shown, best_idx), "kind": "scalar"}

    call = _match_top_call(e, ("find",))
    if call:
        _, inner = call
        args = _split_top_level(inner, ",")
        if len(args) != 2:
            raise ValueError("find 写法：find(a, 值) 或 find(a[l..r], 值)")
        v, lo, hi, _ = _range_target(args[0])
        v = _strip_ref(v)
        k = kind_of(v)
        want = _rhs_value(args[1])
        bp = _bit_packed_range(v, k, lo, hi)
        if bp is not None and want in (0, 1, True, False):
            raw, boff, blen = bp
            idx = _bit_packed_find(raw, boff, blen, 1 if want else 0)
            return {"text": ("下标 %d" % (lo + idx)) if idx >= 0 else "没有找到", "kind": "scalar"}
        pred = _cmp_pred("==", want)
        offset = lo
        for chunk in _iter_number_chunks(v, lo, hi):
            for i, x in enumerate(chunk):
                if pred(x):
                    return {"text": "下标 %d" % (offset + i), "kind": "scalar"}
            offset += len(chunk)
        return {"text": "没有找到", "kind": "scalar"}

    parsed_range = _parse_range_expr(e)
    if parsed_range:
        base_s, lo_s, hi_s = parsed_range
        v = _strip_ref(resolve_expr(base_s))
        lo, hi = _int_of(lo_s), _int_of(hi_s)
        if lo < 0:
            raise IndexError("区间左端不能为负数: %d" % lo)
        if hi < lo:
            raise ValueError("区间右端小于左端")
        if hi - lo + 1 > limit:
            raise ValueError("一次最多查看 %d 项，请分段查询，或用 count / max / min 统计" % limit)
        n = size_of(v)
        if n is not None and hi >= n:
            raise IndexError("区间 [%d..%d] 越界：只有 %d 项（0..%d）" % (lo, hi, n, n - 1))
        its = items_of(v, lo, hi - lo + 1)
        parts = ["[%d]=%s" % (lo + i, _item_short(x, 1) if isinstance(x, gdb.Value) else ("true" if x is True else ("false" if x is False else x)))
                 for i, (_, x) in enumerate(its)]
        return {"text": "  ".join(parts), "kind": "list"}

    mm = _match_top_method(e)
    if mm:
        prefix, op = mm
        v = _strip_ref(resolve_expr(prefix))
        k = kind_of(v)
        n = size_of(v, k)
        if op == "size":
            return {"text": str(n), "kind": "scalar"}
        if op == "empty":
            return {"text": "true" if not n else "false", "kind": "scalar"}
        if not n:
            raise ValueError("容器为空，%s() 没有意义" % op)
        if (op == "top" and k == "stack") or op == "back":
            x = items_of(v, n - 1, 1, k)[0][1]
        else:
            x = items_of(v, 0, 1, k)[0][1]
        return _value_result(x, e)

    _check_no_side_effects(e)
    e_exp = _expand_container_methods(e)
    v = resolve_expr(e_exp)
    return _value_result(v, e)


def _value_result(v, expr):
    if not isinstance(v, gdb.Value):
        s = ("true" if v else "false") if isinstance(v, bool) else str(v)
        return {"text": s, "kind": "scalar"}
    v = _strip_ref(v)
    m = meta(expr, v)
    m["text"] = m.get("value", "")
    return m


def cmd_set_variable(req):
    """Assign the exact symbol selected in the variables pane, even when shadowed."""
    f = frame_at(req.get("frame", 0))
    f.select()
    scope = req.get("scope")
    if scope not in ("local", "global"):
        raise ValueError("变量作用域无效")
    val_expr = str(req["value"])
    if "\n" in val_expr or "\r" in val_expr or ";" in val_expr:
        raise ValueError("赋值表达式不能包含换行或分号")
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
        gdb.execute("set variable *$%s = (%s)" % (target, val_expr), to_string=True)
    finally:
        gdb.set_convenience_variable(target, None)
    return _value_result(sym.value(f) if scope == "local" else sym.value(), req["name"])


# ---------------------------------------------------------------- 无副作用 C++ 整数下标编译器

def _sample_symbol(name, frame, sym_map=None, global_map=None):
    """Automatic sampling must never ask GDB to evaluate C++ expressions."""
    global_only = name.startswith("::")
    cname = name[2:] if global_only else name
    if not global_only and sym_map is not None:
        val = sym_map.get(cname)
        if val is not None:
            return val
    if global_map is not None:
        gsym = global_map.get(cname)
        if gsym is not None:
            return _strip_ref(gsym.value())
    if sym_map is not None and global_map is not None:
        raise KeyError(name)
    symbols = [] if global_only else frame_symbols(frame)
    symbols = symbols + user_globals()
    sym = next((s for s in symbols if clean_name(s.name) == cname), None)
    if sym is None:
        raise KeyError(name)
    return _strip_ref(sym.value(frame))


def _sample_index(value, index):
    value = _strip_ref(value)
    kind = kind_of(value)
    # Access storage directly. In particular, never invoke a user operator[].
    if kind not in ("array", "vector", "stdarray", "seq", "string", "pointer", "bitset"):
        raise ValueError("不支持自动读取这个下标类型")
    if kind == "seq":
        t = _strip_ref_type(value.type)
        if not (_is_std_deque(t) or _is_std_vector_bool(t) or _is_std_span(t) or _is_std_valarray(t)):
            raise ValueError("这个容器不支持下标")
    n = size_of(value, kind)
    if index < 0 or (n is not None and index >= n):
        raise IndexError(index)
    if kind == "pointer":
        if not _ptr_sane(int(value)):
            raise IndexError(index)
        return (value + index).dereference()
    if kind == "string":
        info = _string_info(value)
        if info is None or index >= info[1]:
            raise IndexError(index)
        p = value["_M_str"] if _is_std_string_view(value.type) else value["_M_dataplus"]["_M_p"]
        return (p + index).dereference()
    return nav(value, [["i", index]])


_CPP_TOK_RE = re.compile(
    r"\s*(?:"
    r"(0[xX][0-9a-fA-F']+[uUlL]*|0[bB][01']+[uUlL]*|\d[\d']*[uUlL]*)"
    r"|((?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)"
    r"|(<<|>>|<=|>=|==|!=|&&|\|\||->|\+\+|--|[+\-*/%&|^~!?:()\[\].=<>])"
    r")"
)
_SAMPLE_EXPR_CACHE = {}


class _CppExprParser(object):
    """轻量递归下降 C++ 无副作用整数表达式解析器（支持 ::n, !x, &&, ||, ?:, ->, 1LL）。"""

    def __init__(self, tokens):
        self.toks = tokens
        self.pos = 0
        self.nodes = 0

    def _bump(self):
        self.nodes += 1
        if self.nodes > 128:
            raise ValueError("下标表达式过长")

    def peek(self):
        return self.toks[self.pos] if self.pos < len(self.toks) else None

    def eat(self, val=None):
        t = self.peek()
        if t is None or (val is not None and t != val):
            raise ValueError("语法错误")
        self.pos += 1
        return t

    def parse(self):
        node = self.parse_ternary()
        if self.pos != len(self.toks):
            raise ValueError("意外的标记")
        return node

    def parse_ternary(self):
        cond = self.parse_or()
        if self.peek() == ("op", "?"):
            self.eat()
            self._bump()
            t_br = self.parse_ternary()
            self.eat(("op", ":"))
            f_br = self.parse_ternary()
            return ("?:", cond, t_br, f_br)
        return cond

    def parse_or(self):
        node = self.parse_and()
        while self.peek() == ("op", "||"):
            self.eat()
            self._bump()
            node = ("bin", "||", node, self.parse_and())
        return node

    def parse_and(self):
        node = self.parse_bitor()
        while self.peek() == ("op", "&&"):
            self.eat()
            self._bump()
            node = ("bin", "&&", node, self.parse_bitor())
        return node

    def parse_bitor(self):
        node = self.parse_bitxor()
        while self.peek() == ("op", "|"):
            self.eat()
            self._bump()
            node = ("bin", "|", node, self.parse_bitxor())
        return node

    def parse_bitxor(self):
        node = self.parse_bitand()
        while self.peek() == ("op", "^"):
            self.eat()
            self._bump()
            node = ("bin", "^", node, self.parse_bitand())
        return node

    def parse_bitand(self):
        node = self.parse_eq()
        while self.peek() == ("op", "&"):
            self.eat()
            self._bump()
            node = ("bin", "&", node, self.parse_eq())
        return node

    def parse_eq(self):
        node = self.parse_rel()
        while self.peek() in (("op", "=="), ("op", "!=")):
            op = self.eat()[1]
            self._bump()
            node = ("bin", op, node, self.parse_rel())
        return node

    def parse_rel(self):
        node = self.parse_shift()
        while self.peek() in (("op", "<"), ("op", "<="), ("op", ">"), ("op", ">=")):
            op = self.eat()[1]
            self._bump()
            node = ("bin", op, node, self.parse_shift())
        return node

    def parse_shift(self):
        node = self.parse_add()
        while self.peek() in (("op", "<<"), ("op", ">>")):
            op = self.eat()[1]
            self._bump()
            node = ("bin", op, node, self.parse_add())
        return node

    def parse_add(self):
        node = self.parse_mul()
        while self.peek() in (("op", "+"), ("op", "-")):
            op = self.eat()[1]
            self._bump()
            node = ("bin", op, node, self.parse_mul())
        return node

    def parse_mul(self):
        node = self.parse_unary()
        while self.peek() in (("op", "*"), ("op", "/"), ("op", "%")):
            op = self.eat()[1]
            self._bump()
            node = ("bin", op, node, self.parse_unary())
        return node

    def parse_unary(self):
        t = self.peek()
        if t in (("op", "+"), ("op", "-"), ("op", "~"), ("op", "!")):
            op = self.eat()[1]
            self._bump()
            return ("un", op, self.parse_unary())
        return self.parse_postfix()

    def parse_postfix(self):
        node = self.parse_primary()
        while True:
            t = self.peek()
            if t == ("op", "["):
                self.eat()
                self._bump()
                idx = self.parse_ternary()
                self.eat(("op", "]"))
                node = ("idx", node, idx)
            elif t in (("op", "."), ("op", "->")):
                op = self.eat()[1]
                self._bump()
                nxt = self.eat()
                if nxt[0] != "id":
                    raise ValueError("成员名无效")
                node = ("attr", op, node, nxt[1])
            elif t == ("op", "("):
                raise ValueError("自动采样禁止函数调用")
            else:
                break
        return node

    def parse_primary(self):
        t = self.peek()
        if t is None:
            raise ValueError("表达式不完整")
        if t[0] == "num":
            self.eat()
            self._bump()
            return ("num", t[1])
        if t[0] == "id":
            self.eat()
            self._bump()
            if t[1] == "true":
                return ("num", 1)
            if t[1] == "false":
                return ("num", 0)
            return ("id", t[1])
        if t == ("op", "("):
            self.eat()
            node = self.parse_ternary()
            self.eat(("op", ")"))
            return node
        raise ValueError("不支持的表达式")


def _compile_sample_expr(expr):
    """把下标表达式字符串预编译成轻量 AST（缓存复用，避免每步重复解析）。"""
    key = expr.strip()
    cached = _SAMPLE_EXPR_CACHE.get(key)
    if cached is not None:
        return cached
    if not key or "++" in key or "--" in key:
        _SAMPLE_EXPR_CACHE[key] = False
        return False
    tokens = []
    pos = 0
    n = len(key)
    while pos < n:
        m = _CPP_TOK_RE.match(key, pos)
        if not m or m.end() == pos:
            _SAMPLE_EXPR_CACHE[key] = False
            return False
        pos = m.end()
        g_num, g_id, g_op = m.group(1), m.group(2), m.group(3)
        if g_num is not None:
            s = g_num.replace("'", "").rstrip("uUlL")
            try:
                val = int(s, 0)
            except ValueError:
                _SAMPLE_EXPR_CACHE[key] = False
                return False
            tokens.append(("num", val))
        elif g_id is not None:
            tokens.append(("id", g_id))
        else:
            if g_op in ("++", "--", "="):
                _SAMPLE_EXPR_CACHE[key] = False
                return False
            tokens.append(("op", g_op))
    try:
        ast_node = _CppExprParser(tokens).parse()
    except Exception:
        ast_node = False
    if len(_SAMPLE_EXPR_CACHE) > 4096:
        _SAMPLE_EXPR_CACHE.clear()
    _SAMPLE_EXPR_CACHE[key] = ast_node
    return ast_node


def _to_sample_int(val):
    if isinstance(val, gdb.Value):
        val = _strip_ref(val)
        if _strip_ref_type(val.type).code not in (
            gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR, gdb.TYPE_CODE_BOOL, gdb.TYPE_CODE_ENUM
        ):
            raise ValueError("下标必须是整数")
        return int(val)
    if isinstance(val, bool):
        return 1 if val else 0
    if isinstance(val, int):
        return val
    raise ValueError("下标必须是整数")


def _eval_sample_node(node, frame, sym_map=None, global_map=None):
    tag = node[0]
    if tag == "num":
        return node[1]
    if tag == "id":
        return _sample_symbol(node[1], frame, sym_map, global_map)
    if tag == "attr":
        base = _strip_ref(_eval_sample_node(node[2], frame, sym_map, global_map))
        if node[1] == "->":
            if not _ptr_sane(int(base)):
                raise ValueError("空指针")
            base = base.dereference()
        return base[node[3]]
    if tag == "idx":
        arr = _eval_sample_node(node[1], frame, sym_map, global_map)
        idx = _to_sample_int(_eval_sample_node(node[2], frame, sym_map, global_map))
        return _sample_index(arr, idx)
    if tag == "un":
        a = _to_sample_int(_eval_sample_node(node[2], frame, sym_map, global_map))
        op = node[1]
        if op == "+":
            return a
        if op == "-":
            return -a
        if op == "~":
            return ~a
        if op == "!":
            return 0 if a else 1
    if tag == "?:":
        c = _to_sample_int(_eval_sample_node(node[1], frame, sym_map, global_map))
        return _to_sample_int(_eval_sample_node(node[2] if c else node[3], frame, sym_map, global_map))
    if tag == "bin":
        op = node[1]
        a = _to_sample_int(_eval_sample_node(node[2], frame, sym_map, global_map))
        if op == "&&":
            return 0 if not a else (1 if _to_sample_int(_eval_sample_node(node[3], frame, sym_map, global_map)) else 0)
        if op == "||":
            return 1 if a else (1 if _to_sample_int(_eval_sample_node(node[3], frame, sym_map, global_map)) else 0)
        b = _to_sample_int(_eval_sample_node(node[3], frame, sym_map, global_map))
        if op == "+":
            return a + b
        if op == "-":
            return a - b
        if op == "*":
            return a * b
        if op == "/" or op == "%":
            if b == 0:
                raise ZeroDivisionError()
            q = (abs(a) // abs(b)) * (-1 if (a < 0) != (b < 0) else 1)
            return q if op == "/" else a - q * b
        if op == "<<" and 0 <= b < 128:
            return a << b
        if op == ">>" and 0 <= b < 128:
            return a >> b
        if op == "&":
            return a & b
        if op == "|":
            return a | b
        if op == "^":
            return a ^ b
        if op == "==":
            return 1 if a == b else 0
        if op == "!=":
            return 1 if a != b else 0
        if op == "<":
            return 1 if a < b else 0
        if op == "<=":
            return 1 if a <= b else 0
        if op == ">":
            return 1 if a > b else 0
        if op == ">=":
            return 1 if a >= b else 0
    raise ValueError("自动采样只支持无副作用的整数表达式")


def _sample_int(expr, frame, sym_map=None, global_map=None):
    node = _compile_sample_expr(expr) if isinstance(expr, str) else expr
    if not node:
        raise ValueError("自动采样只支持无副作用的整数表达式")
    return _to_sample_int(_eval_sample_node(node, frame, sym_map, global_map))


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


class ArmBP(gdb.Breakpoint):
    """触发式录制断点：到达 armLine 之前全速运行，命中后动态挂载 TraceBP。"""

    def __init__(self, spec, tracer, line):
        super(ArmBP, self).__init__(spec, gdb.BP_BREAKPOINT, internal=True)
        self.silent = True
        self.tracer = tracer
        self.cp_line = line
        self.cp_entry = False

    def stop(self):
        try:
            return self.tracer.on_arm(self)
        except Exception as e:  # noqa
            self.tracer.errors += 1
            self.tracer.last_error = str(e)
            return False


_JMP_TARGET_RE = re.compile(r"\bj[a-z]+\s+0x([0-9a-fA-F]+)")


def _find_loop_backedge_targets(arch, pc_lo, pc_hi):
    """在 [pc_lo, pc_hi) 的反汇编里找出单行循环向后跳转的目标 PC 集合。"""
    targets = set()
    if pc_hi <= pc_lo or pc_hi - pc_lo > 4096:
        return targets
    try:
        insns = arch.disassemble(pc_lo, pc_hi - 1)
    except Exception:
        return targets
    for ins in insns:
        addr = int(ins["addr"])
        asm = ins.get("asm", "")
        m = _JMP_TARGET_RE.search(asm)
        if m:
            dst = int(m.group(1), 16)
            if pc_lo <= dst < addr:
                targets.add(dst)
    return targets


def _is_crt_main_call(arch, pc):
    try:
        insns = arch.disassemble(pc, count=1)
        if insns and "__main" in insns[0].get("asm", ""):
            return True
    except Exception:
        pass
    return False


def _fn_allowed(fname, filter_fns):
    if not fname or fname.startswith("__") or fname.startswith("_GLOBAL_"):
        return False
    if "__static_initialization" in fname or fname.startswith(_STD_GLOBAL_PREFIXES):
        return False
    if filter_fns:
        short = fname.split("(", 1)[0]
        return (fname in filter_fns) or (short in filter_fns)
    return True


def _line_in_ranges(line, ranges):
    if not ranges:
        return True
    for lo, hi in ranges:
        if lo <= line <= hi:
            return True
    return False


class Tracer(object):
    def __init__(self, req):
        self.mode = req.get("mode", "record")
        self.target = int(req.get("target", -1))
        self.target_line = int(req["targetLine"]) if req.get("targetLine") is not None else None
        self.target_hit_count = int(req["targetHitCount"]) if req.get("targetHitCount") is not None else None
        self.expect_line = int(req["expectLine"]) if req.get("expectLine") is not None else None
        self.expect_func = req.get("expectFunc")
        self.expect_depth = int(req["expectDepth"]) if req.get("expectDepth") is not None else None
        self.diverged = False
        self.actual_line = None
        self.actual_func = None
        self.actual_depth = None
        self._fast_replay = False
        self._fast_replay_native = False
        self._fast_replay_hits = 0

        self.max_steps = int(req.get("maxSteps", 50000))
        self.max_seconds = float(req.get("maxSeconds", 10))
        self.out_path = req.get("out")
        self.filter_fns = set(req.get("functions") or []) or None
        self.line_ranges = [(int(r[0]), int(r[1])) for r in (req.get("lineRanges") or [])] or None
        self.arm_line = int(req["armLine"]) if req.get("armLine") is not None else None
        self.stop_line = int(req["stopLine"]) if req.get("stopLine") is not None else None
        self._armed = self.arm_line is None
        self._arm_bps = []
        self._chosen = []

        # 预编译每行的下标表达式（避免热循环中反复解析）
        self.subs = {}
        for line, lst in (req.get("subs") or {}).items():
            compiled = []
            for base, idx_exprs in lst:
                nodes = [_compile_sample_expr(ie) for ie in idx_exprs]
                if all(nodes):
                    parts = base.split(".")
                    compiled.append((base, base.lstrip(":"), parts, nodes))
            if compiled:
                self.subs[int(line)] = compiled

        self.count = 0
        self.errors = 0
        self.last_error = None
        self.bps = []
        self.fh = None
        self.t0 = None
        self.done = False
        self.truncated = False
        self.reason = None
        self.frame_last = {}        # (fn, depth) -> {name: 最近一次的值}
        self.frame_names = {}       # (fn, depth) -> 当前可见的变量名列表
        self.frame_ids = {}         # (fn, depth) -> unique invocation id
        self.next_frame_id = 0
        self.binding_last_l = {}    # (fn, depth) -> 上次输出的 local bindings
        self.local_lifetimes = {}
        self.next_local_id = 0
        self.pending = {}           # (fn, depth) -> 上一行涉及的下标位置
        self.glast = {}
        self.ilast = {}
        self.szlast = {}
        self.indexed_children = {}
        self.rawlast = {}
        self.gscalar_spans = []     # [(span_addr, span_len, [(offset, name, struct_obj, is_char, is_bool, is_flt, sizeof, sym)])]
        self.gscalar_fallback = []  # [(name, sym)]
        self.gscalar_raw_last = {}  # name -> 上次读出的原始数值
        self.gcontainers = []       # [(name, sym, kind)]
        self._global_bindings = {}
        self._global_sym_map = {}
        self._block_sym_cache = {}  # (blk.start, blk.end) -> [(sym, cname, line, is_arg)]
        self._call_stack = []       # [(fn, caller_sp, depth)]
        self.buf = []

    def _collect_chosen(self, st):
        lt = st.linetable()
        entries = []
        for e in lt:
            if e.line and e.line > 0:
                if hasattr(e, "is_stmt") and not e.is_stmt:
                    continue
                entries.append((int(e.pc), int(e.line)))
        entries.sort()
        if not entries:
            return []

        try:
            arch = gdb.newest_frame().architecture()
        except Exception:
            arch = None

        # 解析每个 entry 对应的函数块
        resolved = []
        fn_ok = {}
        blk_cache = {}
        for pc, line in entries:
            blk = gdb.block_for_pc(pc)
            fsym = blk.function if blk is not None else None
            fb = blk
            while fb is not None and fsym is None:
                fb = fb.superblock
                fsym = fb.function if fb is not None else None
            fname = fsym.name if fsym is not None else ""
            fstart = fb.start if fb is not None else -1
            fend = fb.end if fb is not None else -1
            if fname not in fn_ok:
                fn_ok[fname] = _fn_allowed(fname, self.filter_fns)
            if not fn_ok[fname]:
                resolved.append((pc, line, None, -1, -1))
            else:
                resolved.append((pc, line, fname, fstart, fend))

        # 按连续同函数同行分组，保留：
        # 1) 每组首 PC（函数入口标 entry=True）
        # 2) 单行函数 / 同行首语句：紧随入口 PC 之后的非 __main 实体 PC（entry=False）
        # 3) 单行循环：同行内存在向后跳转边时的循环体目标 PC（entry=False）
        chosen = []
        seen_pc = set()
        n = len(resolved)
        i = 0
        while i < n:
            pc0, line, fname, fstart, fend = resolved[i]
            if fname is None:
                i += 1
                continue
            j = i + 1
            while j < n and resolved[j][2] == fname and resolved[j][1] == line:
                j += 1
            if _line_in_ranges(line, self.line_ranges):
                is_entry = (pc0 == fstart)
                if pc0 not in seen_pc:
                    chosen.append((pc0, line, is_entry))
                    seen_pc.add(pc0)
                if j - i > 1:
                    next_pc = resolved[j][0] if (j < n and resolved[j][2] == fname) else fend
                    if is_entry:
                        pc1 = resolved[i + 1][0]
                        is_main = fname in ("main", "main()")
                        if pc1 not in seen_pc and not (is_main and arch is not None and _is_crt_main_call(arch, pc1)):
                            chosen.append((pc1, line, False))
                            seen_pc.add(pc1)
                        # 单行函数内同时带单行循环
                        if arch is not None and next_pc > pc1:
                            for dst in sorted(_find_loop_backedge_targets(arch, pc1, next_pc)):
                                if dst not in seen_pc:
                                    chosen.append((dst, line, False))
                                    seen_pc.add(dst)
                    elif arch is not None and next_pc > pc0:
                        for dst in sorted(_find_loop_backedge_targets(arch, pc0, next_pc)):
                            if dst not in seen_pc:
                                chosen.append((dst, line, False))
                                seen_pc.add(dst)
            i = j
        return chosen

    def _prepare_globals(self):
        self._global_bindings = {}
        self._global_sym_map = {}
        self.gscalar_spans = []
        self.gscalar_fallback = []
        self.gcontainers = []
        scalar_addrs = []
        for s in user_globals():
            cname = clean_name(s.name)
            self._global_bindings[cname] = "g:%s:%s" % (s.line, cname)
            self._global_sym_map[cname] = s
            try:
                v = s.value()
            except Exception:
                continue
            vr = _strip_ref(v)
            k = kind_of(vr)
            if k == "scalar":
                if "const" in str(s.type):
                    continue
                t = _strip_ref_type(vr.type).unqualified()
                fmt = _struct_fmt(t)
                addr = int(vr.address) if vr.address is not None else None
                if addr is not None and _ptr_sane(addr) and fmt and fmt not in ("__int128_s", "__int128_u"):
                    scalar_addrs.append((
                        addr, t.sizeof, cname, struct.Struct("<" + fmt),
                        _is_char(t), t.code == gdb.TYPE_CODE_BOOL, t.code == gdb.TYPE_CODE_FLT,
                        t.code == gdb.TYPE_CODE_ENUM, s
                    ))
                else:
                    self.gscalar_fallback.append((cname, s))
            elif k in ("vector", "seq", "set", "map", "heap", "stack", "queue", "string"):
                # 跳过 std::forward_list 避免每步 O(N) 遍历
                if k == "seq" and _is_std_forward_list(vr.type):
                    continue
                self.gcontainers.append((cname, s, k))

        # 把相邻（间距 <= 256B）静态标量合并为单次 read_memory 跨度
        scalar_addrs.sort(key=lambda x: x[0])
        for item in scalar_addrs:
            addr, sz = item[0], item[1]
            if self.gscalar_spans:
                sp_addr, sp_len, items = self.gscalar_spans[-1]
                if addr <= sp_addr + sp_len + 256:
                    new_end = max(sp_addr + sp_len, addr + sz)
                    items.append((addr - sp_addr,) + item[2:] + (sz,))
                    self.gscalar_spans[-1] = (sp_addr, new_end - sp_addr, items)
                    continue
            self.gscalar_spans.append((addr, sz, [(0,) + item[2:] + (sz,)]))

    def _install_bps(self, chosen):
        for pc, line, is_entry in chosen:
            bp = TraceBP("*0x%x" % pc, self, line, is_entry)
            self.bps.append(bp)

    def install(self):
        if self.mode == "replay" and self.target < 0:
            raise ValueError("重放目标步数 target 必须 >= 0")
        sym = gdb.lookup_global_symbol("main")
        if sym is None or sym.symtab is None:
            raise RuntimeError("找不到 main 的调试信息，请用 -g 编译")
        st = sym.symtab
        chosen = self._collect_chosen(st)
        self._chosen = chosen

        if self.mode == "replay" and self.target_line is not None and self.target_hit_count is not None and self.target_hit_count >= 1:
            line_pcs = [(pc, ln, ent) for pc, ln, ent in chosen if ln == self.target_line]
            if len(line_pcs) == 1:
                # 使用原生 gdb.Breakpoint（不覆写 stop()）配合 ignore_count，
                # 让前 K-1 次命中完全在 GDB C 层跳过，零 Python 回调开销。
                pc, ln, _ = line_pcs[0]
                bp = gdb.Breakpoint("*0x%x" % pc, gdb.BP_BREAKPOINT, internal=True)
                bp.silent = True
                if self.target_hit_count > 1:
                    bp.ignore_count = self.target_hit_count - 1
                self.bps.append(bp)
                self._fast_replay = True
                self._fast_replay_native = True
                gdb.events.stop.connect(self._on_fast_replay_stop)
            elif len(line_pcs) > 1:
                # 同一行有多个 PC（如单行循环）：只装这一行的断点，仍跳过全文件其他 99% 断点
                self._install_bps(line_pcs)
                self._fast_replay = True
                self._fast_replay_native = False
                self._fast_replay_hits = 0
            else:
                self._install_bps(chosen)
        elif self.mode == "record" and self.arm_line is not None:
            arm_pcs = [(pc, ln) for pc, ln, _ in chosen if ln == self.arm_line]
            if arm_pcs:
                self._armed = False
                for pc, ln in arm_pcs:
                    self._arm_bps.append(ArmBP("*0x%x" % pc, self, ln))
            else:
                self._armed = True
                self._install_bps(chosen)
        else:
            self._install_bps(chosen)

        if self.mode == "record":
            self._prepare_globals()
            if self.out_path:
                self.fh = open(self.out_path, "w", encoding="utf-8", buffering=1 << 20)
        self.t0 = time.time()
        gdb.events.exited.connect(self._on_exit)
        return {"breakpoints": len(self.bps) + len(self._arm_bps), "file": st.filename, "fastReplay": self._fast_replay}

    def on_arm(self, arm_bp):
        if self._armed:
            return False
        self._armed = True
        for bp in self._arm_bps:
            try:
                bp.delete()
            except Exception:
                pass
        self._arm_bps = []
        self._install_bps(self._chosen)
        return self.hit(arm_bp)

    def clear(self):
        for bp in self.bps:
            try:
                bp.delete()
            except Exception:
                pass
        self.bps = []
        for bp in self._arm_bps:
            try:
                bp.delete()
            except Exception:
                pass
        self._arm_bps = []
        if self._fast_replay_native:
            try:
                gdb.events.stop.disconnect(self._on_fast_replay_stop)
            except Exception:
                pass
            self._fast_replay_native = False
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
                                      "seconds": round(time.time() - self.t0, 3) if self.t0 else None},
                                     ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n")
            self.fh.close()
            self.fh = None

    def flush(self):
        if self.fh and self.buf:
            self.fh.write("\n".join(self.buf) + "\n")
            self.buf = []

    def _on_fast_replay_stop(self, ev):
        if not isinstance(ev, gdb.BreakpointEvent):
            return
        if not any(b in self.bps for b in getattr(ev, "breakpoints", ())):
            return
        self.count = self.target + 1
        self.done = True
        self._check_replay_divergence_line(self.target_line)

    def _check_replay_divergence_line(self, cp_line):
        f = gdb.newest_frame()
        fn = f.name() or "?"
        depth = self._frame_depth(f, fn)
        self.actual_line = cp_line
        self.actual_func = fn
        self.actual_depth = depth
        self.diverged = False
        if self.expect_line is not None and self.actual_line != self.expect_line:
            self.diverged = True
        elif self.expect_func is not None and self.actual_func != self.expect_func:
            self.diverged = True
        elif self.expect_depth is not None and self.actual_depth != self.expect_depth:
            self.diverged = True

    def _check_replay_divergence(self, bp):
        self._check_replay_divergence_line(bp.cp_line)

    def hit(self, bp):
        if self.mode == "replay":
            if self._fast_replay:
                self._fast_replay_hits += 1
                if self._fast_replay_hits >= self.target_hit_count:
                    self.count = self.target + 1
                    self.done = True
                    self._check_replay_divergence(bp)
                    return True
                return False
            idx = self.count
            self.count += 1
            if idx >= self.target:
                self.done = True
                self._check_replay_divergence(bp)
                return True
            return False

        idx = self.count
        self.count += 1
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
        try:
            line_json = json.dumps(rec, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except ValueError:
            line_json = json.dumps(_sanitize_json(rec), ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        self.buf.append(line_json)
        if self.stop_line is not None and bp.cp_line == self.stop_line:
            self.reason = "stopLine"
            self.flush()
            return True
        if len(self.buf) >= 2048:
            self.flush()
        return False

    def _caller_sp(self, frame):
        try:
            older = frame.older()
            if older is None:
                return 0, None
            try:
                sp = int(older.read_register("sp"))
            except Exception:
                sp = int(older.read_register("rsp"))
            return sp, older
        except Exception:
            return -1, None

    def _full_depth(self, f):
        d = 0
        x = f.older()
        while x is not None:
            d += 1
            x = x.older()
        return d

    def _frame_depth(self, f, fn):
        """O(1) 增量栈深维护，消除深层 DFS 下的 O(N^2) GDB 栈回溯开销。"""
        sp, older = self._caller_sp(f)
        if sp >= 0 and self._call_stack:
            top = self._call_stack[-1]
            if top[0] == fn and top[1] == sp:
                return top[2]
            # 1) 检查是否返回到栈中已有帧
            for k in range(len(self._call_stack) - 2, -1, -1):
                entry = self._call_stack[k]
                if entry[0] == fn and entry[1] == sp:
                    del self._call_stack[k + 1:]
                    return entry[2]
            # 2) 检查是否是栈顶帧的直接子调用
            if older is not None and (older.name() or "?") == top[0]:
                older_sp, _ = self._caller_sp(older)
                if older_sp == top[1]:
                    nd = top[2] + 1
                    self._call_stack.append((fn, sp, nd))
                    return nd
        # 兜底：首步或经过未追踪的库函数回调（如 std::sort comparator）
        d = self._full_depth(f)
        if sp >= 0:
            if self._call_stack and d > self._call_stack[-1][2]:
                self._call_stack.append((fn, sp, d))
            else:
                self._call_stack = [(fn, sp, d)]
        return d

    def _block_entries(self, block):
        key = (block.start, block.end)
        cached = self._block_sym_cache.get(key)
        if cached is not None:
            return cached
        items = []
        for sym in block:
            if not (sym.is_variable or sym.is_argument):
                continue
            if sym.name.startswith("__"):
                continue
            items.append((sym, clean_name(sym.name), sym.line, sym.is_argument))
        self._block_sym_cache[key] = items
        return items

    def _collect_frame_locals(self, frame, line):
        """单次遍历当前帧块链，同时收集可见局部与被遮蔽局部（替代每步 3+ 次 frame_symbols）。"""
        try:
            block = frame.block()
        except RuntimeError:
            return [], []
        seen_names = set()
        vis_args = []
        vis_locs = []
        all_items = []
        b = block
        while b is not None:
            for sym, cname, sline, is_arg in self._block_entries(b):
                if not is_arg and sline and line and sline > line:
                    continue
                is_visible = cname not in seen_names
                if is_visible:
                    seen_names.add(cname)
                    if is_arg:
                        vis_args.append((sym, cname, sline))
                    else:
                        vis_locs.append((sym, cname, sline))
                all_items.append((sym, cname, sline, is_visible))
            if b.function is not None:
                break
            b = b.superblock
        if len(vis_locs) > 1:
            vis_locs.sort(key=lambda x: x[2])
        return vis_args + vis_locs, all_items

    def _binding_id(self, base, bindings):
        global_only = base.startswith("::")
        root = base.lstrip(":").split(".")[0]
        return (None if global_only else bindings["l"].get(root)) or bindings["g"].get(root)

    def _invalidate_extent(self, prefix, size, changes):
        """Invalidate removed cells permanently; growing again must not revive old samples."""
        previous = self.szlast.get(prefix)
        self.szlast[prefix] = size
        if previous == size or (previous is not None and size > previous):
            return
        buckets = self.indexed_children.get(prefix)
        if not buckets:
            return
        dead_indices = []
        for index, keys in buckets.items():
            if index < size:
                continue
            dead_indices.append(index)
            for key in keys:
                if key in self.ilast:
                    self.ilast.pop(key)
                    self.rawlast.pop(key, None)
                    changes[key] = None
        for index in dead_indices:
            buckets.pop(index, None)

    def _remember_index_parts(self, identity, base_clean, ks, full_key):
        prefix = identity + "|" + base_clean
        for k in ks:
            buckets = self.indexed_children.setdefault(prefix, {})
            buckets.setdefault(k, set()).add(full_key)
            prefix = "%s[%d]" % (prefix, k)

    def _remember_number(self, key, value, changes):
        raw = str(int(value))
        if self.rawlast.get(key) != raw:
            self.rawlast[key] = raw
            changes[key] = raw

    def _sub_keys(self, line, frame, bindings, sym_map):
        """使用预编译下标 AST 与当步 sym_map 计算本行下标，避免重复解析和扫描符号表。"""
        out = []
        gmap = self._global_sym_map
        for base, base_clean, parts, nodes in self.subs.get(line, ()):
            try:
                identity = self._binding_id(base, bindings)
                if identity is None:
                    continue
                ks = [_sample_int(nd, frame, sym_map, gmap) for nd in nodes]
            except Exception:
                continue
            key = identity + "|" + base_clean + "".join("[%d]" % k for k in ks)
            out.append((key, base, base_clean, parts, ks, identity))
        return out

    def _read_keys(self, keys, ix, frame, bindings, raw_changes, sym_map, skip_keys=None):
        gmap = self._global_sym_map
        for key, base, base_clean, parts, ks, identity in keys:
            if skip_keys is not None and key in skip_keys:
                continue
            try:
                if self._binding_id(base, bindings) != identity:
                    continue
                v = _sample_symbol(parts[0], frame, sym_map, gmap)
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
                    if vk == "seq" and _is_std_forward_list(v.type):
                        continue
                    n = size_of(v, vk)
                    if n is None:
                        continue
                    s = "size=%s" % n
                    self._invalidate_extent(key, n, ix)
                else:
                    s = _item_short(v, 1)
            except Exception:
                continue
            if self.ilast.get(key) != s:
                self.ilast[key] = s
                ix[key] = s
                self._remember_index_parts(identity, base_clean, ks, key)
            if skip_keys is not None:
                skip_keys.add(key)

    def _read_global_scalars(self, g, global_numbers):
        inf = gdb.selected_inferior()
        sentinels = CFG["sentinels"]
        raw_last = self.gscalar_raw_last
        glast = self.glast
        for sp_addr, sp_len, items in self.gscalar_spans:
            try:
                buf = inf.read_memory(sp_addr, sp_len).tobytes()
            except Exception:
                for _, cname, _, _, _, _, _, _, sym, _ in items:
                    try:
                        val = _strip_ref(sym.value())
                        s = scalar_item(val)[0]
                        if s in ("∞", "-∞"):
                            global_numbers[cname] = val
                        if glast.get(cname) != s:
                            glast[cname] = s
                            g[cname] = s
                    except Exception:
                        continue
                continue
            for off, cname, st_obj, is_ch, is_b, is_f, is_enum, sym, sz in items:
                raw_v = st_obj.unpack_from(buf, off)[0]
                prev_raw = raw_last.get(cname)
                if prev_raw is not None and prev_raw == raw_v and not (is_f and math.isnan(raw_v)):
                    continue
                raw_last[cname] = raw_v
                if is_b:
                    s = "true" if raw_v else "false"
                elif is_f:
                    if math.isnan(raw_v):
                        s = "NaN"
                    elif math.isinf(raw_v):
                        s = "-∞" if raw_v < 0 else "∞"
                    else:
                        s = repr(raw_v) if abs(raw_v) < 1e15 else "%.6g" % raw_v
                elif is_enum:
                    try:
                        s = str(_strip_ref(sym.value()))
                    except Exception:
                        s = str(raw_v)
                elif is_ch:
                    b = raw_v & 0xFF
                    s = ("'%s'" % chr(b)) if 32 <= b < 127 else ("%d" % raw_v)
                else:
                    sen = sentinels.get(raw_v) if sz >= 4 else None
                    if sen is not None:
                        s = "-∞" if raw_v < 0 else "∞"
                        global_numbers[cname] = raw_v
                    else:
                        s = str(raw_v)
                if glast.get(cname) != s:
                    glast[cname] = s
                    g[cname] = s

        for cname, sym in self.gscalar_fallback:
            try:
                val = _strip_ref(sym.value())
                s = scalar_item(val)[0]
                if s in ("∞", "-∞"):
                    global_numbers[cname] = val
            except Exception:
                continue
            if glast.get(cname) != s:
                glast[cname] = s
                g[cname] = s

    def capture(self, bp, idx):
        f = gdb.newest_frame()
        fn = f.name() or "?"
        depth = self._frame_depth(f, fn)
        rec = {"s": idx, "l": bp.cp_line, "f": fn, "d": depth}
        fkey = (fn, depth)
        changed = {}
        local_sizes = {}
        local_numbers = {}
        sym_map = {}

        if bp.cp_entry:
            rec["e"] = 1
            # 进入函数（含递归的新一层）：这一层的旧记录作废
            self.frame_last.pop(fkey, None)
            self.frame_names.pop(fkey, None)
            self.pending.pop(fkey, None)
            self.frame_ids.pop(fkey, None)
            self.binding_last_l.pop(fkey, None)

        if fkey not in self.frame_ids:
            self.frame_ids[fkey] = self.next_frame_id
            self.next_frame_id += 1
        frame_id = self.frame_ids[fkey]

        local_bindings = {}
        current_lifetimes = {}
        if not bp.cp_entry:
            vis_list, all_items = self._collect_frame_locals(f, bp.cp_line)
            val_cache = {}
            for sym, cname, sline, is_visible in all_items:
                try:
                    raw_val = sym.value(f)
                    addr_s = str(raw_val.address) if raw_val.address is not None else "?"
                except Exception:
                    raw_val = None
                    addr_s = "?"
                val_cache[id(sym)] = raw_val
                if is_visible and raw_val is not None:
                    sym_map[cname] = _strip_ref(raw_val)
                sig = (sline, cname, addr_s)
                previous = self.local_lifetimes.get(frame_id)
                identity = previous.get(sig) if previous is not None else None
                if identity is None:
                    identity = "l:%s:%s" % (frame_id, self.next_local_id)
                    self.next_local_id += 1
                current_lifetimes[sig] = identity
                if is_visible:
                    local_bindings[cname] = identity

            last = self.frame_last.setdefault(fkey, {})
            names = []
            for sym, cname, _ in vis_list:
                raw_val = val_cache.get(id(sym))
                if raw_val is None:
                    continue
                try:
                    v = _strip_ref(raw_val)
                    k = kind_of(v)
                    if k == "scalar":
                        s = scalar_item(v)[0]
                        if s in ("∞", "-∞"):
                            local_numbers[cname] = v
                    elif k == "pointer":
                        s = pointer_str(v)
                    elif k == "string":
                        info = _string_info(v)
                        if info is None:
                            continue
                        s = _string_repr(v, 40)
                        local_sizes[cname] = info[1]
                    elif k == "pair":
                        s = _item_short(v)
                    elif k in ("vector", "seq", "set", "map", "heap", "stack", "queue"):
                        if k == "seq" and _is_std_forward_list(v.type):
                            continue
                        n = size_of(v, k)
                        if n is None:
                            continue
                        s = "size=%d" % n
                        local_sizes[cname] = n
                    else:
                        continue
                except Exception:
                    continue
                if s.startswith("<"):
                    continue
                names.append(cname)
                if last.get(cname) != s:
                    last[cname] = s
                    changed[cname] = s
            if self.frame_names.get(fkey) != names:
                self.frame_names[fkey] = names
                rec["n"] = names

        self.local_lifetimes[frame_id] = current_lifetimes
        bindings = {"l": local_bindings, "g": self._global_bindings}
        if self.binding_last_l.get(fkey) != local_bindings:
            self.binding_last_l[fkey] = dict(local_bindings)
            rec["b"] = bindings

        g = {}
        global_sizes = {}
        global_numbers = {}
        self._read_global_scalars(g, global_numbers)
        for cname, sym, k in self.gcontainers:
            try:
                v = _strip_ref(sym.value())
                if k == "string":
                    info = _string_info(v)
                    if info is None:
                        continue
                    s = _string_repr(v, 40)
                    global_sizes[cname] = info[1]
                else:
                    n = size_of(v, k)
                    if n is None:
                        continue
                    s = "size=%d" % n
                    global_sizes[cname] = n
            except Exception:
                continue
            if self.glast.get(cname) != s:
                self.glast[cname] = s
                g[cname] = s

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
            read_done = set()
            prev = self.pending.get(fkey)
            if prev:
                self._read_keys(prev, ix, f, bindings, raw_changes, sym_map, read_done)
            keys = self._sub_keys(bp.cp_line, f, bindings, sym_map)
            self._read_keys(keys, ix, f, bindings, raw_changes, sym_map, read_done)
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
    res = {"active": True, "mode": t.mode, "count": t.count, "done": t.done, "truncated": t.truncated,
           "reason": t.reason, "errors": t.errors, "lastError": t.last_error}
    if t.mode == "replay":
        res["diverged"] = t.diverged
        if t.actual_line is not None:
            res["actualLine"] = t.actual_line
        if t.actual_func is not None:
            res["actualFunc"] = t.actual_func
        if t.actual_depth is not None:
            res["actualDepth"] = t.actual_depth
        if t.expect_line is not None:
            res["expectLine"] = t.expect_line
        if t.expect_func is not None:
            res["expectFunc"] = t.expect_func
    return res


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

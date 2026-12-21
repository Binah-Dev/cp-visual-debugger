// 执行轨迹存储：读取 tracer 写出的 NDJSON，支持任意步的状态重建、监视、条件定位。不依赖 vscode。
import * as fs from 'fs';

interface Change<T = string | undefined> { s: number[]; v: T[]; }
interface Bindings { l: Record<string, string>; g: Record<string, string>; }

export interface TraceMeta {
  steps: number; truncated: boolean; reason: string | null; seconds: number | null;
  exitCode: number | null; errors: number; lastError?: string | null;
}

export interface StepInfo { step: number; line: number; fn: string; depth: number; entry: boolean; }

export interface TraceState extends StepInfo {
  locals: { name: string; value: string; changed: boolean }[];
  globals: { name: string; value: string; changed: boolean }[];
  arrays: { base: string; cells: [string, string, boolean][]; scope?: 'local' | 'global'; id?: string }[];
}

function lastLE(arr: number[], s: number): number {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= s) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function push<T>(map: Map<string, Change<T>>, key: string, s: number, v: T) {
  let c = map.get(key);
  if (!c) { c = { s: [], v: [] }; map.set(key, c); }
  c.s.push(s); c.v.push(v);
}

const CMP: Record<string, (a: number | bigint, b: number | bigint) => boolean> = {
  '==': (a, b) => a <= b && a >= b, '!=': (a, b) => a < b || a > b, '<': (a, b) => a < b,
  '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};

function comparisonNumber(v: string | undefined): number | bigint | undefined {
  if (v !== undefined && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  return numOf(v);
}

export function numOf(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  if (t === '∞') return Infinity;
  if (t === '-∞') return -Infinity;
  if (t === 'true') return 1;
  if (t === 'false') return 0;
  const m = /^size=(\d+)$/.exec(t);
  if (m) return +m[1];
  const ch = /^'(.)'$/.exec(t);
  if (ch) return ch[1].charCodeAt(0);
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

const EMPTY_BINDINGS: Bindings = { l: {}, g: {} };

export class TraceStore {
  lines: number[] = [];
  depth: number[] = [];
  fnIdx: number[] = [];
  entry: Uint8Array = new Uint8Array(0);
  fns: string[] = [];
  meta: TraceMeta = { steps: 0, truncated: false, reason: null, seconds: null, exitCode: null, errors: 0 };
  private locals = new Map<string, Change>();           // `${frameKey}:${name}`
  private localByName = new Map<string, Change>();      // name -> 跨帧的全部变化
  private globals = new Map<string, Change>();
  private subs = new Map<string, Change>();             // 'id|dist[4]' 或旧格式 'dist[4]'
  private subsByBase = new Map<string, Set<string>>();
  private subsByUnscoped = new Map<string, Set<string>>(); // 'dist[4]' -> 所有带作用域的键
  private names = new Map<string, Change<string[]>>();  // 直接存 JS 数组，零 JSON.parse 开销
  private bindings = new Map<string, Change<Bindings>>(); // 直接存 JS 对象，零 JSON.parse 开销
  private bindingSteps: number[] = [];                  // 作用域绑定发生变化的步（稀疏索引）
  private globalBindings: Record<string, string> = {};  // 兼容增量全局绑定（首步下发后可省去重复）
  private scopedSubs = false;
  private rawNumbers = new Map<string, Change>();
  private entries = new Map<string, number[]>();        // frameKey -> 进入函数的步
  private lineSteps = new Map<number, number[]>();
  private changedAt = new Map<number, string[]>();      // step -> 本步记录到的变化键

  static load(file: string): TraceStore {
    const t = new TraceStore();
    const text = fs.readFileSync(file, 'utf8');
    const fnMap = new Map<string, number>();
    const entryList: number[] = [];
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      let r: any;
      try { r = JSON.parse(raw); } catch { continue; }
      if (r.end) {
        t.meta = { steps: t.lines.length, truncated: !!r.truncated, reason: r.reason ?? null, seconds: r.seconds ?? null, exitCode: r.exitCode ?? null, errors: r.errors ?? 0, lastError: r.lastError };
        continue;
      }
      const s = t.lines.length;
      if (r.s !== s) continue;
      t.lines.push(r.l);
      t.depth.push(r.d);
      let fi = fnMap.get(r.f);
      if (fi === undefined) { fi = t.fns.length; t.fns.push(r.f); fnMap.set(r.f, fi); }
      t.fnIdx.push(fi);
      if (r.e) entryList.push(s);
      const fk = `${r.f}#${r.d}`;
      const ch: string[] = [];
      let bindingChanged = false;
      if (r.e) {
        const a = t.entries.get(fk) ?? [];
        a.push(s);
        t.entries.set(fk, a);
        bindingChanged = true;
      }
      if (Array.isArray(r.n)) { push(t.names, fk, s, r.n as string[]); bindingChanged = true; }
      if (r.b && typeof r.b === 'object') {
        const bObj = r.b as { l?: Record<string, string>; g?: Record<string, string> };
        if (bObj.g && Object.keys(bObj.g).length > 0) {
          t.globalBindings = { ...t.globalBindings, ...bObj.g };
        }
        const merged: Bindings = { l: bObj.l ?? {}, g: bObj.g ? { ...t.globalBindings, ...bObj.g } : t.globalBindings };
        push(t.bindings, fk, s, merged);
        t.scopedSubs = true;
        bindingChanged = true;
      }
      if (bindingChanged) t.bindingSteps.push(s);
      if (r.q) for (const [k, v] of Object.entries<string>(r.q)) push(t.rawNumbers, k, s, v);
      if (r.v) for (const [k, v] of Object.entries<string>(r.v)) { push(t.locals, `${fk}:${k}`, s, v); push(t.localByName, k, s, v); ch.push(k); }
      if (r.g) for (const [k, v] of Object.entries<string>(r.g)) { push(t.globals, k, s, v); ch.push(k); }
      if (r.x) for (const [k, v] of Object.entries<string | null>(r.x)) {
        push(t.subs, k, s, v ?? undefined); ch.push(k);
        const br = k.indexOf('[');
        const base = br >= 0 ? k.slice(0, br) : k;
        let set = t.subsByBase.get(base); if (!set) { set = new Set(); t.subsByBase.set(base, set); }
        set.add(k);
        const sep = k.indexOf('|');
        const unscoped = sep >= 0 ? k.slice(sep + 1) : k;
        let uset = t.subsByUnscoped.get(unscoped); if (!uset) { uset = new Set(); t.subsByUnscoped.set(unscoped, uset); }
        uset.add(k);
      }
      if (ch.length) t.changedAt.set(s, ch);
      let ls = t.lineSteps.get(r.l); if (!ls) { ls = []; t.lineSteps.set(r.l, ls); } ls.push(s);
    }
    t.entry = new Uint8Array(t.lines.length);
    for (const s of entryList) t.entry[s] = 1;
    if (!t.meta.steps) t.meta.steps = t.lines.length;
    return t;
  }

  get length(): number { return this.lines.length; }

  info(s: number): StepInfo {
    return { step: s, line: this.lines[s], fn: this.fns[this.fnIdx[s]], depth: this.depth[s], entry: !!this.entry[s] };
  }

  private frameKey(s: number) { return `${this.fns[this.fnIdx[s]]}#${this.depth[s]}`; }

  private since(fk: string, s: number): number {
    const e = this.entries.get(fk);
    if (!e) return 0;
    const i = lastLE(e, s);
    return i < 0 ? 0 : e[i];
  }

  private valueIn<T>(c: Change<T> | undefined, s: number, from = 0): T | undefined {
    if (!c) return undefined;
    const i = lastLE(c.s, s);
    if (i < 0 || c.s[i] < from) return undefined;
    return c.v[i];
  }

  visibleNames(s: number): string[] {
    if (this.entry[s]) return [];
    const fk = this.frameKey(s);
    return this.valueIn(this.names.get(fk), s, this.since(fk, s)) ?? [];
  }

  local(name: string, s: number): string | undefined {
    if (this.entry[s]) return undefined;
    const fk = this.frameKey(s);
    const from = this.since(fk, s);
    const vis = this.valueIn(this.names.get(fk), s, from);
    if (!vis || !vis.includes(name)) return undefined;
    return this.valueIn(this.locals.get(`${fk}:${name}`), s, from);
  }

  global(name: string, s: number): string | undefined { return this.valueIn(this.globals.get(name), s); }

  private bindingsAt(s: number): Bindings {
    const fk = this.frameKey(s);
    const b = this.valueIn(this.bindings.get(fk), s, this.since(fk, s));
    if (b) return b;
    return this.scopedSubs ? { l: {}, g: this.globalBindings } : EMPTY_BINDINGS;
  }

  private numberAt(key: string, s: number, displayed: string | undefined): string | undefined {
    return displayed === '∞' || displayed === '-∞' ? this.valueIn(this.rawNumbers.get(key), s) ?? displayed : displayed;
  }

  sub(key: string, s: number, raw = false): string | undefined {
    if (this.scopedSubs) {
      const globalOnly = key.startsWith('::');
      key = key.replace(/^::/, '');
      const root = key.split(/[.\[]/, 1)[0];
      const b = this.bindingsAt(s);
      const id = (!globalOnly && b.l[root]) || b.g[root];
      if (!id) return undefined;
      key = `${id}|${key}`;
    }
    const displayed = this.valueIn(this.subs.get(key), s);
    return raw ? this.numberAt(key, s, displayed) : displayed;
  }

  hitCountAt(line: number, s: number): number {
    const arr = this.lineSteps.get(line);
    if (!arr || !arr.length) return 0;
    return lastLE(arr, s) + 1;
  }

  hitsUpTo(s: number): Record<number, number> {
    const out: Record<number, number> = {};
    for (const [line, arr] of this.lineSteps) {
      const n = lastLE(arr, s) + 1;
      if (n > 0) out[line] = n;
    }
    return out;
  }

  /** 找第 line 行在 from 之后（或之前）的下一次执行 */
  nextLine(line: number, from: number, back = false): number {
    const arr = this.lineSteps.get(line);
    if (!arr || !arr.length) return -1;
    if (back) {
      const i = lastLE(arr, from - 1);
      return i >= 0 ? arr[i] : arr[arr.length - 1];
    }
    const i = lastLE(arr, from);
    return i + 1 < arr.length ? arr[i + 1] : arr[0];
  }

  state(s: number): TraceState {
    const info = this.info(s);
    const ch = new Set(this.changedAt.get(s) ?? []);
    const fk = this.frameKey(s);
    const from = this.since(fk, s);
    const vis = this.entry[s] ? [] : (this.valueIn(this.names.get(fk), s, from) ?? []);
    const locals = vis.map(name => ({
      name,
      value: this.valueIn(this.locals.get(`${fk}:${name}`), s, from) ?? '?',
      changed: ch.has(name),
    }));
    const globals: TraceState['globals'] = [];
    for (const [name, c] of this.globals) {
      const v = this.valueIn(c, s);
      if (v !== undefined) globals.push({ name, value: v, changed: ch.has(name) });
    }
    const arrays: TraceState['arrays'] = [];
    const bindings = this.bindingsAt(s);
    for (const [storedBase, keys] of this.subsByBase) {
      const sep = storedBase.indexOf('|');
      const id = sep < 0 ? undefined : storedBase.slice(0, sep);
      const base = sep < 0 ? storedBase : storedBase.slice(sep + 1);
      const root = base.split('.')[0];
      let scope: 'local' | 'global' | undefined;
      if (id) {
        if (bindings.l[root] === id) scope = 'local';
        else if (bindings.g[root] === id) scope = 'global';
        else continue;
      }
      const cells: [string, string, boolean][] = [];
      for (const k of keys) {
        const v = this.valueIn(this.subs.get(k), s);
        if (v !== undefined) cells.push([k.slice(storedBase.length), v, ch.has(k)]);
      }
      if (!cells.length) continue;
      cells.sort((a, b) => cmpIndex(a[0], b[0]));
      arrays.push({ base, cells: cells.slice(0, 64), ...(id ? { id, scope } : {}) });
    }
    return { ...info, locals, globals, arrays };
  }

  /** 在第 s 步求一个监视表达式：变量名、a[i][j]（下标可为变量）、x.size()、数字、INF */
  resolve(expr: string, s: number, raw = false): string | undefined {
    const e = expr.trim();
    if (!e) return undefined;
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(e)) return e;
    if (e === 'INF' || e === '∞') return '∞';
    if (e === '-INF' || e === '-∞') return '-∞';
    if (e === 'true' || e === 'false') return e;
    let m = /^((?:::)?[A-Za-z_]\w*)\s*\.\s*size\s*\(\s*\)$/.exec(e);
    if (m) {
      const v = this.resolve(m[1], s);
      const n = v && /^size=(\d+)$/.exec(v);
      return n ? n[1] : undefined;
    }
    if (/^(?:::)?[A-Za-z_]\w*$/.test(e)) {
      const name = e.replace(/^::/, '');
      const globalOnly = e.startsWith('::');
      const b = this.bindingsAt(s);
      const localId = !globalOnly && b.l[name];
      const displayed = globalOnly ? this.global(name, s) : localId ? this.local(name, s) : this.local(name, s) ?? this.global(name, s);
      const id = localId || b.g[name];
      return raw && id ? this.numberAt(`${id}|${name}`, s, displayed) : displayed;
    }
    m = /^((?:::)?[A-Za-z_][\w.]*)\s*((?:\[[^\[\]]+\])+)$/.exec(e);
    if (m) {
      const idx = m[2].slice(1, -1).split('][');
      const ks: number[] = [];
      for (const ie of idx) {
        const t = ie.trim();
        let n: number | undefined;
        if (/^-?\d+$/.test(t)) n = +t;
        else {
          const am = /^([A-Za-z_]\w*)\s*([+-])\s*(\d+)$/.exec(t);
          if (am) { const b = numOf(this.resolve(am[1], s)); n = b === undefined ? undefined : am[2] === '+' ? b + +am[3] : b - +am[3]; }
          else n = numOf(this.resolve(t, s));
        }
        if (n === undefined || !Number.isFinite(n)) return undefined;
        ks.push(n);
      }
      return this.sub(m[1] + ks.map(k => `[${k}]`).join(''), s, raw);
    }
    return undefined;
  }

  isSimpleKey(expr: string): boolean { return /^(?:::)?[A-Za-z_]\w*$/.test(expr.trim()) || /^(?:::)?[A-Za-z_][\w.]*(\[-?\d+\])+$/.test(expr.replace(/\s+/g, '')); }

  /** 表达式的每一次变化：[步, 新值]（对带作用域的简单标量/常量下标也走稀疏快速路径） */
  changesOf(expr: string, limit = 5000): [number, string][] {
    const e = expr.replace(/\s+/g, '');
    const out: [number, string][] = [];
    if (!this.length) return out;

    // 稀疏快速路径 1：常量下标（支持带作用域的 a[0] 与 ::a[0]）
    if (/^(?:::)?[A-Za-z_][\w.]*(\[-?\d+\])+$/.test(e)) {
      const globalOnly = e.startsWith('::');
      const unscoped = e.replace(/^::/, '');
      const scopedKeys = this.subsByUnscoped.get(unscoped);
      if (!scopedKeys || !scopedKeys.size) return out;
      if (!this.scopedSubs) {
        const c = this.subs.get(unscoped);
        if (c) for (let i = 0; i < c.s.length && out.length < limit; i++) { const v = c.v[i]; if (v !== undefined) out.push([c.s[i], v]); }
        return out;
      }
      const stepSet = new Set<number>();
      let hasLocal = false;
      for (const k of scopedKeys) {
        if (globalOnly && !k.startsWith('G:')) continue;
        if (!k.startsWith('G:')) hasLocal = true;
        const c = this.subs.get(k);
        if (c) for (const st of c.s) stepSet.add(st);
      }
      if (!stepSet.size) return out;
      if (hasLocal || (!globalOnly && scopedKeys.size > 1)) {
        for (const st of this.bindingSteps) stepSet.add(st);
      }
      const steps = [...stepSet].sort((a, b) => a - b);
      let prev: string | undefined;
      for (const s of steps) {
        const v = this.resolve(e, s);
        if (v !== undefined && v !== prev) { out.push([s, v]); if (out.length >= limit) break; }
        prev = v;
      }
      return out;
    }

    // 稀疏快速路径 2：标量变量或容器 .size()（支持 ::x 与带作用域局部变量）
    const sizeMatch = /^((?:::)?[A-Za-z_]\w*)\.size\(\)$/.exec(e);
    const scalarTarget = sizeMatch ? sizeMatch[1] : (/^(?:::)?[A-Za-z_]\w*$/.test(e) ? e : null);
    if (scalarTarget) {
      const globalOnly = scalarTarget.startsWith('::');
      const name = scalarTarget.replace(/^::/, '');
      const gc = this.globals.get(name);
      const lc = globalOnly ? undefined : this.localByName.get(name);
      if (!gc && !lc) return out;
      if (globalOnly) {
        let prev: string | undefined;
        for (let i = 0; i < gc!.s.length && out.length < limit; i++) {
          const s = gc!.s[i];
          const v = sizeMatch ? this.resolve(e, s) : gc!.v[i];
          if (v !== undefined && v !== prev) out.push([s, v]);
          prev = v;
        }
        return out;
      }
      const stepSet = new Set<number>();
      if (lc) for (const st of lc.s) stepSet.add(st);
      if (gc) for (const st of gc.s) stepSet.add(st);
      if (lc) {
        // 函数进入/返回/作用域切换可能改变同名局部与全局变量的可见性
        for (const st of this.bindingSteps) stepSet.add(st);
        // 返回父帧也可能改变当前帧
        for (let s = 1; s < this.length; s++) {
          if (this.depth[s] !== this.depth[s - 1] || this.fnIdx[s] !== this.fnIdx[s - 1]) stepSet.add(s);
        }
      }
      const steps = [...stepSet].sort((a, b) => a - b);
      let prev: string | undefined;
      for (const s of steps) {
        const v = this.resolve(e, s);
        if (v !== undefined && v !== prev) { out.push([s, v]); if (out.length >= limit) break; }
        prev = v;
      }
      return out;
    }

    // 动态下标（如 dist[u]）：逐步求值
    let prev: string | undefined;
    const n = Math.min(this.length, 200000);
    for (let s = 0; s < n && out.length < limit; s++) {
      const v = this.resolve(e, s);
      if (v !== undefined && v !== prev) out.push([s, v]);
      prev = v;
    }
    return out;
  }

  /** 条件定位：从 from 之后找“条件由假变真”的第一步，到末尾后从头回绕（缓存上一步结果，避免重复求值） */
  gotoCond(cond: string, from: number): { step: number; wrapped: boolean } | { error: string } {
    const m = /^(.+?)\s*(==|!=|<=|>=|<|>)\s*(.+)$/.exec(cond.trim());
    if (!m) return { error: '条件写法：goto 表达式 运算符 值，例如 goto u == 4、goto dist[5] != INF' };
    const op = CMP[m[2]];
    const lhs = m[1].trim(), rhs = m[3].trim();
    const raw = !/^(?:-?INF|-?∞)$/.test(lhs) && !/^(?:-?INF|-?∞)$/.test(rhs);
    const test = (s: number) => {
      const a = comparisonNumber(this.resolve(lhs, s, raw)), b = comparisonNumber(this.resolve(rhs, s, raw));
      return a !== undefined && b !== undefined && op(a, b);
    };
    const T = this.length;
    if (!T) return { error: '轨迹为空' };
    let prev = from >= 0 && from < T ? test(from) : false;
    for (let k = 1; k <= T; k++) {
      const s = (from + k) % T;
      if (s === 0) prev = false;
      const cur = test(s);
      if (cur && !prev) return { step: s, wrapped: s <= from };
      prev = cur;
    }
    return { error: '整条轨迹里没有满足这个条件的步（注意：轨迹只记录了标量变量、容器大小和源码里出现过的下标位置）' };
  }

  /** 时间线用的压缩数据 */
  summary() {
    return { steps: this.length, lines: this.lines, depth: this.depth, fnIdx: this.fnIdx, fns: this.fns, entry: Array.from(this.entry), meta: this.meta };
  }
}

function cmpIndex(a: string, b: string): number {
  const na = a.match(/-?\d+/g)?.map(Number) ?? [], nb = b.match(/-?\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

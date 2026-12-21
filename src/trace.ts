// 执行轨迹存储：读取 tracer 写出的 NDJSON，支持任意步的状态重建、监视、条件定位。不依赖 vscode。
import * as fs from 'fs';

interface Change { s: number[]; v: (string | undefined)[]; }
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

function push(map: Map<string, Change>, key: string, s: number, v: string | undefined) {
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

export class TraceStore {
  lines: number[] = [];
  depth: number[] = [];
  fnIdx: number[] = [];
  entry: Uint8Array = new Uint8Array(0);
  fns: string[] = [];
  meta: TraceMeta = { steps: 0, truncated: false, reason: null, seconds: null, exitCode: null, errors: 0 };
  private locals = new Map<string, Change>();       // `${frameKey}:${name}`
  private localByName = new Map<string, Change>();  // name -> 跨帧的全部变化
  private globals = new Map<string, Change>();
  private subs = new Map<string, Change>();         // 'dist[4]'
  private subsByBase = new Map<string, Set<string>>();
  private names = new Map<string, Change>();        // frameKey -> 可见变量名（JSON 数组）
  private bindings = new Map<string, Change>();
  private scopedSubs = false;
  private rawNumbers = new Map<string, Change>();
  private entries = new Map<string, number[]>();    // frameKey -> 进入函数的步
  private lineSteps = new Map<number, number[]>();
  private changedAt = new Map<number, string[]>();  // step -> 本步记录到的变化键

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
      if (r.s !== s) continue; // 防御：不连续的记录直接丢弃
      t.lines.push(r.l);
      t.depth.push(r.d);
      let fi = fnMap.get(r.f);
      if (fi === undefined) { fi = t.fns.length; t.fns.push(r.f); fnMap.set(r.f, fi); }
      t.fnIdx.push(fi);
      if (r.e) entryList.push(s);
      const fk = `${r.f}#${r.d}`;
      const ch: string[] = [];
      if (r.e) { const a = t.entries.get(fk) ?? []; a.push(s); t.entries.set(fk, a); }
      if (r.n) push(t.names, fk, s, JSON.stringify(r.n));
      if (r.b) { push(t.bindings, fk, s, JSON.stringify(r.b)); t.scopedSubs = true; }
      if (r.q) for (const [k, v] of Object.entries<string>(r.q)) push(t.rawNumbers, k, s, v);
      if (r.v) for (const [k, v] of Object.entries<string>(r.v)) { push(t.locals, `${fk}:${k}`, s, v); push(t.localByName, k, s, v); ch.push(k); }
      if (r.g) for (const [k, v] of Object.entries<string>(r.g)) { push(t.globals, k, s, v); ch.push(k); }
      if (r.x) for (const [k, v] of Object.entries<string | null>(r.x)) {
        push(t.subs, k, s, v ?? undefined); ch.push(k);
        const base = k.slice(0, k.indexOf('['));
        let set = t.subsByBase.get(base); if (!set) { set = new Set(); t.subsByBase.set(base, set); }
        set.add(k);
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

  private valueIn(c: Change | undefined, s: number, from = 0): string | undefined {
    if (!c) return undefined;
    const i = lastLE(c.s, s);
    if (i < 0 || c.s[i] < from) return undefined;
    return c.v[i];
  }

  visibleNames(s: number): string[] {
    const fk = this.frameKey(s);
    if (this.entry[s]) return [];
    const v = this.valueIn(this.names.get(fk), s, this.since(fk, s));
    return v ? JSON.parse(v) : [];
  }

  local(name: string, s: number): string | undefined {
    const fk = this.frameKey(s);
    if (!this.visibleNames(s).includes(name)) return undefined;
    return this.valueIn(this.locals.get(`${fk}:${name}`), s, this.since(fk, s));
  }

  global(name: string, s: number): string | undefined { return this.valueIn(this.globals.get(name), s); }

  private bindingsAt(s: number): Bindings {
    const fk = this.frameKey(s);
    const v = this.valueIn(this.bindings.get(fk), s, this.since(fk, s));
    return v ? JSON.parse(v) : { l: {}, g: {} };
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
    const locals = this.visibleNames(s).map(name => ({ name, value: this.local(name, s) ?? '?', changed: ch.has(name) }));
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

  /** 表达式的每一次变化：[步, 新值] */
  changesOf(expr: string, limit = 5000): [number, string][] {
    const e = expr.replace(/\s+/g, '');
    const out: [number, string][] = [];
    if (!this.scopedSubs && /^[A-Za-z_][\w.]*(\[-?\d+\])+$/.test(e)) {
      const c = this.subs.get(e);
      if (c) for (let i = 0; i < c.s.length && out.length < limit; i++) { const v = c.v[i]; if (v !== undefined) out.push([c.s[i], v]); }
      return out;
    }
    if (!this.scopedSubs && /^[A-Za-z_]\w*$/.test(e)) {
      const lc = this.localByName.get(e);
      const gc = this.globals.get(e);
      const merged: [number, string][] = [];
      if (lc) for (let i = 0; i < lc.s.length; i++) { const v = lc.v[i]; if (v !== undefined) merged.push([lc.s[i], v]); }
      if (gc) for (let i = 0; i < gc.s.length; i++) { const v = gc.v[i]; if (v !== undefined) merged.push([gc.s[i], v]); }
      merged.sort((a, b) => a[0] - b[0]);
      let prev: string | undefined;
      for (const [s, v] of merged) { if (v !== prev) out.push([s, v]); prev = v; if (out.length >= limit) break; }
      return out;
    }
    // 下标里有变量：逐步求值
    let prev: string | undefined;
    const n = Math.min(this.length, 200000);
    for (let s = 0; s < n && out.length < limit; s++) {
      const v = this.resolve(e, s);
      if (v !== undefined && v !== prev) out.push([s, v]);
      prev = v;
    }
    return out;
  }

  /** 条件定位：从 from 之后找“条件由假变真”的第一步，到末尾后从头回绕 */
  gotoCond(cond: string, from: number): { step: number; wrapped: boolean } | { error: string } {
    const m = /^(.+?)\s*(==|!=|<=|>=|<|>)\s*(.+)$/.exec(cond.trim());
    if (!m) return { error: '条件写法：goto 表达式 运算符 值，例如 goto u == 4、goto dist[5] != INF' };
    const op = CMP[m[2]];
    const raw = !/^(?:-?INF|-?∞)$/.test(m[1].trim()) && !/^(?:-?INF|-?∞)$/.test(m[3].trim());
    const test = (s: number) => {
      const a = comparisonNumber(this.resolve(m[1], s, raw)), b = comparisonNumber(this.resolve(m[3], s, raw));
      return a !== undefined && b !== undefined && op(a, b);
    };
    const T = this.length;
    for (let k = 1; k <= T; k++) {
      const s = (from + k) % T;
      if (test(s) && (s === 0 || !test(s - 1))) return { step: s, wrapped: s <= from };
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

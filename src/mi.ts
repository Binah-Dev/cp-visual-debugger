// GDB/MI 解析与 GDB 进程封装。不依赖 vscode，可以单独测试。
import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { EventEmitter } from 'events';

export type MIValue = string | MIValue[] | MITuple;
export interface MITuple { [key: string]: MIValue }

export interface MIRecord {
  kind: 'result' | 'exec' | 'status' | 'notify' | 'console' | 'target' | 'log' | 'prompt' | 'raw';
  token?: number;
  cls?: string;
  data?: MITuple;
  text?: string;
}

/** 解析 MI 的 C 字符串（含八进制转义的 UTF-8 字节），返回 [文本, 结束位置] */
export function parseCString(s: string, i: number): [string, number] {
  if (s[i] !== '"') throw new Error('expected c-string at ' + i);
  i++;
  const bytes: number[] = [];
  const pushStr = (str: string) => { for (const b of Buffer.from(str, 'utf8')) bytes.push(b); };
  while (i < s.length) {
    const c = s[i];
    if (c === '"') { i++; break; }
    if (c === '\\') {
      const n = s[i + 1];
      if (n >= '0' && n <= '7') {
        let j = i + 1, oct = '';
        while (j < s.length && oct.length < 3 && s[j] >= '0' && s[j] <= '7') oct += s[j++];
        bytes.push(parseInt(oct, 8) & 0xff);
        i = j;
        continue;
      }
      const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b' };
      pushStr(map[n] ?? n);
      i += 2;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    pushStr(ch);
    i += ch.length;
  }
  return [Buffer.from(bytes).toString('utf8'), i];
}

function parseValue(s: string, i: number): [MIValue, number] {
  const c = s[i];
  if (c === '"') return parseCString(s, i);
  if (c === '{') {
    const obj: MITuple = {};
    i++;
    if (s[i] === '}') return [obj, i + 1];
    while (i < s.length) {
      const [k, v, j] = parseResult(s, i);
      addField(obj, k, v);
      i = j;
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; break; }
      throw new Error('bad tuple at ' + i);
    }
    return [obj, i];
  }
  if (c === '[') {
    const arr: MIValue[] = [];
    i++;
    if (s[i] === ']') return [arr, i + 1];
    while (i < s.length) {
      if (s[i] === '"' || s[i] === '{' || s[i] === '[') {
        const [v, j] = parseValue(s, i);
        arr.push(v);
        i = j;
      } else {
        const [k, v, j] = parseResult(s, i);
        const o: MITuple = {}; o[k] = v; arr.push(o);
        i = j;
      }
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; break; }
      throw new Error('bad list at ' + i);
    }
    return [arr, i];
  }
  throw new Error('bad value at ' + i + ': ' + s.slice(i, i + 20));
}

function addField(obj: MITuple, k: string, v: MIValue) {
  if (k in obj) {
    const prev = obj[k];
    if (Array.isArray(prev) && (prev as any).__multi) prev.push(v);
    else { const a: any = [prev, v]; a.__multi = true; obj[k] = a; }
  } else obj[k] = v;
}

function parseResult(s: string, i: number): [string, MIValue, number] {
  const eq = s.indexOf('=', i);
  if (eq < 0) throw new Error('bad result at ' + i);
  const key = s.slice(i, eq);
  const [v, j] = parseValue(s, eq + 1);
  return [key, v, j];
}

function parseResults(s: string, i: number): MITuple {
  const obj: MITuple = {};
  while (i < s.length && s[i] === ',') {
    const [k, v, j] = parseResult(s, i + 1);
    addField(obj, k, v);
    i = j;
  }
  return obj;
}

export function parseMILine(line: string): MIRecord {
  if (line === '(gdb)' || line === '(gdb) ') return { kind: 'prompt' };
  let i = 0;
  let tok = '';
  while (i < line.length && line[i] >= '0' && line[i] <= '9') tok += line[i++];
  const c = line[i];
  const token = tok ? parseInt(tok, 10) : undefined;
  try {
    if (c === '^' || c === '*' || c === '+' || c === '=') {
      let j = i + 1;
      while (j < line.length && line[j] !== ',') j++;
      const cls = line.slice(i + 1, j);
      const data = parseResults(line, j);
      const kind = c === '^' ? 'result' : c === '*' ? 'exec' : c === '+' ? 'status' : 'notify';
      return { kind, token, cls, data };
    }
    if (!tok && (c === '~' || c === '@' || c === '&') && line[i + 1] === '"') {
      const [text] = parseCString(line, i + 1);
      return { kind: c === '~' ? 'console' : c === '@' ? 'target' : 'log', text };
    }
  } catch { /* 不是合法 MI，当作原始输出 */ }
  return { kind: 'raw', text: line };
}

/** 把字符串转成 MI 命令里的 C 字符串字面量 */
export function miQuote(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
}

/** JSON 化并把非 ASCII 字符转成 \uXXXX，避免 Windows 下 GDB 的代码页问题 */
export function asciiJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export class MIError extends Error {
  constructor(message: string, public readonly command: string) { super(message); }
}

export interface MIResult { cls: string; data: MITuple; console: string; }

interface QueuedCmd { cmd: string; timeoutMs: number; resolve: (r: MIResult) => void; reject: (e: Error) => void; }
interface Pending extends QueuedCmd { token: number; console: string[]; timer?: NodeJS.Timeout; }

export const CPVIZ_BEGIN = '@@CPVIZ@@';
export const CPVIZ_END = '@@END@@';
export const DEFAULT_MI_TIMEOUT_MS = 15000;

export class Gdb extends EventEmitter {
  private proc?: ChildProcessWithoutNullStreams;
  private nextToken = 1;
  private current?: Pending;
  private queue: QueuedCmd[] = [];
  private buf = '';
  private killTimer?: NodeJS.Timeout;
  public exited = false;
  public log: (line: string) => void = () => { /* 默认不记录 */ };

  start(gdbPath: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): void {
    this.exited = false;
    this.proc = spawn(gdbPath, args, { cwd, env: env ?? process.env, windowsHide: true });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');
    // 防止 GDB 崩溃退出时 stdin 写入触发未捕获 EPIPE 异常
    this.proc.stdin.on('error', e => { this.log('stdin error: ' + e.message); });
    this.proc.stdout.on('data', (d: string) => this.onData(d));
    this.proc.stderr.on('data', (d: string) => this.emit('stderr', d));
    this.proc.on('error', e => {
      this.exited = true;
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined; }
      this.failAll(e);
      this.emit('error', e);
    });
    this.proc.on('exit', code => {
      this.exited = true;
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined; }
      this.failAll(new Error('GDB 已退出'));
      this.emit('exit', code);
    });
  }

  get pid(): number | undefined { return this.proc?.pid; }

  private clearCurrentTimer(p?: Pending) {
    if (p?.timer) { clearTimeout(p.timer); p.timer = undefined; }
  }

  private failAll(e: Error) {
    if (this.current) {
      const p = this.current;
      this.current = undefined;
      this.clearCurrentTimer(p);
      p.reject(e);
    }
    for (const q of this.queue.splice(0)) q.reject(e);
  }

  private onData(d: string) {
    this.buf += d;
    let start = 0;
    let nl: number;
    while ((nl = this.buf.indexOf('\n', start)) >= 0) {
      let line = this.buf.slice(start, nl);
      start = nl + 1;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      this.log('<- ' + (line.length > 400 ? line.slice(0, 400) + '…' : line));
      this.onLine(line);
    }
    if (start > 0) this.buf = this.buf.slice(start);
  }

  private onLine(line: string) {
    const rec = parseMILine(line);
    switch (rec.kind) {
      case 'result': {
        const p = this.current;
        // 对已发送 token 的请求要求精确匹配 token，防止无 token 的异步 ^error 误完成排队命令
        if (p && rec.token === p.token) {
          this.current = undefined;
          this.clearCurrentTimer(p);
          const consoleText = p.console.join('');
          if (rec.cls === 'error') {
            const msg = (rec.data?.msg as string) ?? 'GDB 错误';
            p.reject(new MIError(msg, p.cmd));
          } else p.resolve({ cls: rec.cls!, data: rec.data ?? {}, console: consoleText });
          this.pump();
        } else if (rec.token === undefined && rec.cls === 'error') {
          this.log('<- (unmatched error) ' + String(rec.data?.msg ?? ''));
        }
        break;
      }
      case 'console':
        if (this.current) this.current.console.push(rec.text!);
        else this.emit('console', rec.text);
        break;
      case 'exec': this.emit('exec', rec); break;
      case 'notify': this.emit('notify', rec); break;
      case 'status': break;
      case 'target': this.emit('target', rec.text); break;
      case 'log': this.emit('logstream', rec.text); break;
      case 'prompt': break;
      case 'raw': this.emit('raw', rec.text); break;
    }
  }

  private pump() {
    if (this.current || !this.queue.length || !this.proc) return;
    if (this.exited || !this.proc.stdin.writable) {
      this.failAll(new Error('GDB 输入通道已关闭'));
      return;
    }
    const q = this.queue.shift()!;
    const token = this.nextToken++;
    const pending: Pending = { token, cmd: q.cmd, timeoutMs: q.timeoutMs, resolve: q.resolve, reject: q.reject, console: [] };
    if (q.timeoutMs > 0) {
      pending.timer = setTimeout(() => {
        if (this.current !== pending) return;
        this.current = undefined;
        this.clearCurrentTimer(pending);
        pending.reject(new MIError(`GDB 命令超时（${Math.round(q.timeoutMs / 1000)}s）：${q.cmd}`, q.cmd));
        this.pump();
      }, q.timeoutMs);
    }
    this.current = pending;
    const line = token + q.cmd;
    this.log('-> ' + line);
    try {
      this.proc.stdin.write(line + '\n');
    } catch (e: any) {
      if (this.current === pending) {
        this.current = undefined;
        this.clearCurrentTimer(pending);
        pending.reject(new Error('写入 GDB 失败：' + (e?.message ?? String(e))));
        this.pump();
      }
    }
  }

  /** 发送一条 MI 命令；命令按顺序串行执行，带超时保护避免队列永久卡死。 */
  send(cmd: string, timeoutMs = DEFAULT_MI_TIMEOUT_MS): Promise<MIResult> {
    if (this.exited) return Promise.reject(new Error('GDB 已退出'));
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  /** 绕开队列直接写一行（用于 -exec-interrupt：程序运行时队列可能被同步模式阻塞） */
  sendNow(cmd: string): void {
    if (!this.proc || this.exited || !this.proc.stdin.writable) return;
    const line = this.nextToken++ + cmd;
    this.log('-> (now) ' + line);
    try { this.proc.stdin.write(line + '\n'); } catch { /* ignore */ }
  }

  console(command: string, timeoutMs = DEFAULT_MI_TIMEOUT_MS): Promise<MIResult> {
    return this.send('-interpreter-exec console ' + miQuote(command), timeoutMs);
  }

  /** 调用 cpviz Python 命令，返回 result 字段 */
  async py<T = any>(name: string, args: unknown = {}, timeoutMs = DEFAULT_MI_TIMEOUT_MS): Promise<T> {
    const r = await this.console(name + ' ' + asciiJson(args), timeoutMs);
    const text = r.console;
    const a = text.lastIndexOf(CPVIZ_BEGIN);
    const b = text.lastIndexOf(CPVIZ_END);
    if (a < 0 || b < a) throw new Error('cpviz 没有返回结果：' + text.slice(0, 300));
    const obj = JSON.parse(text.slice(a + CPVIZ_BEGIN.length, b));
    if (!obj.ok) throw new Error(obj.error);
    return obj.result as T;
  }

  kill(graceMs = 300): void {
    this.clearCurrentTimer(this.current);
    try { if (this.proc?.stdin.writable) this.proc.stdin.end(); } catch { /* ignore */ }
    const p = this.proc;
    if (!p || this.exited) return;
    if (this.killTimer) clearTimeout(this.killTimer);
    const forceTerminate = () => {
      try {
        if (this.exited) return;
        if (process.platform === 'win32' && p.pid) {
          const tk = spawn('taskkill', ['/F', '/T', '/PID', String(p.pid)], { windowsHide: true, stdio: 'ignore' });
          tk.on('error', () => { try { p.kill(); } catch { /* ignore */ } });
        } else {
          p.kill('SIGKILL');
        }
      } catch { /* ignore */ }
    };
    if (graceMs <= 0) forceTerminate();
    else this.killTimer = setTimeout(forceTerminate, graceMs);
  }
}

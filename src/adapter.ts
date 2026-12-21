// 自研调试适配器：DAP 请求 ↔ GDB/MI 命令 + cpviz Python 扩展。不依赖 vscode，可独立运行测试。
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import {
  Breakpoint, BreakpointEvent, ContinuedEvent, Event, ExitedEvent, Handles, InitializedEvent, LoggingDebugSession,
  OutputEvent, Scope, Source, StackFrame, StoppedEvent, TerminatedEvent, Thread,
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import { compile, buildDirFor, defaultBuildRoot, ensureBreakHelper, BuildResult } from './build';
import { Gdb, MIRecord, MITuple, miQuote } from './mi';
import { SubTable } from './subscripts';
import { normalizePathKey } from './toolchain';

export interface CpvizLaunchArgs extends DebugProtocol.LaunchRequestArguments {
  sourceFile: string;
  compilerPath: string;
  compilerFlags: string[];
  boundsCheck?: boolean;
  buildRoot?: string;
  usePch?: boolean;
  gdbPath: string;
  pythonScript: string;
  printerDirs?: string[];
  stdinFile?: string | null;
  stdinText?: string;
  args?: string[];
  stopAtEntry?: boolean;
  record?: boolean;
  defaultCount?: number;
  sentinels?: string[];
  maxSteps?: number;
  maxSeconds?: number;
  subs?: SubTable;
  unbufferedStdout?: boolean;
  externalConsole?: boolean;
  logMI?: boolean;
  skipStd?: boolean;
  cwd?: string;
}

type Phase = 'init' | 'running' | 'stopped' | 'exited' | 'startMain' | 'recording' | 'replaying';

interface ReplayAction {
  kind: 'replay';
  target: number;
  targetLine?: number;
  targetHitCount?: number;
  expectLine?: number;
  expectFunc?: string;
  expectDepth?: number;
}

interface FrameRef { thread: number; level: number; }
interface VarRef {
  thread: number; level: number;
  scope?: 'local' | 'global';     // 作用域节点
  root?: string; rootScope?: 'local' | 'global' | 'expr';
  path?: unknown[];
  kind?: string; size?: number | null;
  rangeStart?: number; rangeEnd?: number;   // “更多”节点
}

const SEQ_KINDS = new Set(['array', 'vector', 'stdarray', 'seq', 'set', 'map', 'heap', 'stack', 'queue', 'bitset']);
const MAX_STDOUT_EMIT_BYTES = 16 * 1024 * 1024; // 单次执行最多推送 16 MiB 到面板与调试控制台，防止死循环刷屏 OOM
const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

export function translateError(msg: string): string {
  let m: RegExpMatchArray | null;
  if ((m = msg.match(/No symbol "(.+?)" in current context/))) return `当前作用域没有变量 ${m[1]}`;
  if ((m = msg.match(/Cannot access memory at address (\S+)/))) return `无法读取地址 ${m[1]} 的内存（可能是越界或野指针）`;
  if (/The program is not being run/.test(msg)) return '程序没有在运行';
  if (/not meaningful in the outermost frame/.test(msg)) return '已经在最外层函数，无法跳出';
  if (/No registers/.test(msg)) return '程序没有在运行';
  return msg.replace(/^(\w+Error|error): /, '');
}

const SIGNALS: Record<string, string> = {
  SIGSEGV: '段错误（SIGSEGV）：常见原因是数组越界、空指针，或递归太深导致栈溢出',
  SIGFPE: '算术异常（SIGFPE）：常见原因是除以 0 或对 0 取模',
  SIGABRT: '程序中止（SIGABRT）：assert 失败，或越界检查模式发现了越界访问',
  SIGILL: '非法指令（SIGILL）：常见原因是有返回值的函数忘了 return',
  SIGBUS: '总线错误（SIGBUS）：内存访问未对齐或越界',
};

function syncSharedScript(src: string, buildRoot: string): string {
  const dst = path.join(buildRoot, 'cpviz.py');
  try {
    fs.mkdirSync(buildRoot, { recursive: true });
    const srcStat = fs.statSync(src);
    let needCopy = true;
    try {
      const dstStat = fs.statSync(dst);
      if (dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) needCopy = false;
    } catch { /* need copy */ }
    if (needCopy) {
      fs.copyFileSync(src, dst);
      try { fs.utimesSync(dst, srcStat.atime, srcStat.mtime); } catch { /* ignore */ }
    }
    return dst;
  } catch {
    return src;
  }
}

export class CpvizDebugSession extends LoggingDebugSession {
  private gdb = new Gdb();
  private args!: CpvizLaunchArgs;
  private phase: Phase = 'init';
  private build?: BuildResult;
  private buildRoot = '';
  private buildDir = '';
  private inFile = '';
  private outFile = '';
  private traceFile = '';
  private outOffset = 0;
  private outTruncated = false;
  private outDecoder = new StringDecoder('utf8');
  private inferiorAlive = false;
  private inferiorPid?: number;
  private asyncMode = false;
  private replayTarget = -1;
  private startAction: { kind: 'record' } | ReplayAction | null = null;
  private traceLoaded = false;
  private stopThread = 1;
  private frames = new Map<number, FrameRef>();
  private nextFrameId = 1;
  private vars = new Handles<VarRef>();
  private bps = new Map<string, string[]>();     // 规范化路径键 -> GDB 断点号
  private bpStates = new Map<string, DebugProtocol.Breakpoint>();
  private userBpCount = 0;
  private configured = false;
  private launched = false;
  private sourceBase = '';
  private terminating = false;
  private execChain: Promise<void> = Promise.resolve();
  private pauseRequested = false;
  private pauseTimer?: NodeJS.Timeout;
  private breakHelperPromise?: Promise<string | null>;
  private stopSnapCache = new Map<string, any>();

  constructor() {
    super();
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
  }

  // ------------------------------------------------------------ 基础
  protected initializeRequest(response: DebugProtocol.InitializeResponse): void {
    response.body = {
      supportsConfigurationDoneRequest: true,
      supportsEvaluateForHovers: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsTerminateRequest: true,
      supportsSetVariable: true,
      supportsDelayedStackTraceLoading: true,
      supportsValueFormattingOptions: false,
      supportsRestartRequest: false,
    };
    this.sendResponse(response);
  }

  private out(text: string, category: 'console' | 'stdout' | 'stderr' | 'important' = 'console') {
    this.sendEvent(new OutputEvent(text.endsWith('\n') ? text : text + '\n', category));
  }

  private custom(name: string, body: unknown) { this.sendEvent(new Event(name, body)); }

  private clearPauseTimer() {
    if (this.pauseTimer) { clearTimeout(this.pauseTimer); this.pauseTimer = undefined; }
  }

  // ------------------------------------------------------------ 启动
  protected async launchRequest(response: DebugProtocol.LaunchResponse, args: CpvizLaunchArgs): Promise<void> {
    this.args = args;
    this.sourceBase = path.basename(args.sourceFile);
    try {
      if (!args.sourceFile || !fs.existsSync(args.sourceFile)) throw new Error('找不到要调试的源文件：' + args.sourceFile);
      this.buildRoot = defaultBuildRoot(args.buildRoot);
      this.buildDir = buildDirFor(this.buildRoot, args.sourceFile);
      if (process.platform === 'win32') {
        // 异步预热极速中断辅助程序，不阻塞首次启动
        this.breakHelperPromise = ensureBreakHelper(this.buildRoot, args.compilerPath);
      }

      // 1. 编译
      this.out(`编译 ${this.sourceBase} …`);
      const b = await compile({
        sourceFile: args.sourceFile, compiler: args.compilerPath, flags: args.compilerFlags,
        buildDir: this.buildDir, buildRoot: this.buildRoot, boundsCheck: args.boundsCheck,
        ioHeader: true, usePch: args.usePch,
      });
      this.build = b;
      this.custom('cpviz/build', { ok: b.ok, diagnostics: b.diagnostics, output: b.output, command: b.command, skipped: b.skipped, usedPch: b.usedPch, ms: b.ms });
      if (!b.ok) {
        this.out(b.output || '编译失败', 'stderr');
        throw new Error('编译失败，错误已列在“问题”面板中');
      }
      this.out(b.skipped ? '源文件与头文件没有变化，跳过编译' : `编译完成，用时 ${(b.ms / 1000).toFixed(1)} 秒${b.usedPch ? '（PCH 加速）' : ''}`);
      if (b.output.trim()) this.out(b.output, 'stderr');

      // 2. 输入输出文件
      this.inFile = path.join(this.buildDir, 'input.txt');
      this.outFile = path.join(this.buildDir, 'output.txt');
      this.traceFile = path.join(this.buildDir, 'trace.ndjson');
      if (args.stdinText !== undefined) fs.writeFileSync(this.inFile, args.stdinText);
      else if (args.stdinFile) fs.copyFileSync(args.stdinFile, this.inFile);
      else fs.writeFileSync(this.inFile, '');

      // 3. 启动 GDB
      if (args.logMI) this.gdb.log = l => this.out(l);
      this.gdb.on('exec', (r: MIRecord) => { this.execChain = this.execChain.then(() => this.onExec(r)).catch(() => undefined); });
      this.gdb.on('notify', (r: MIRecord) => this.onNotify(r));
      this.gdb.on('stderr', (t: string) => this.out(t, 'stderr'));
      this.gdb.on('target', (t: string) => this.out(t, 'stdout'));
      this.gdb.on('raw', (t: string) => this.out(t, 'stdout'));
      this.gdb.on('exit', () => {
        this.clearPauseTimer();
        this.inferiorAlive = false;
        this.inferiorPid = undefined;
        if (!this.terminating) { this.out('GDB 已退出', 'stderr'); this.sendEvent(new TerminatedEvent()); }
      });
      this.gdb.on('error', (e: Error) => this.out(`无法启动 GDB（${args.gdbPath}）：${e.message}`, 'stderr'));
      const runCwd = args.cwd && isAscii(args.cwd) && fs.existsSync(args.cwd) ? args.cwd : this.buildDir;
      this.gdb.start(args.gdbPath, ['--interpreter=mi2', '-q', '-nx'], runCwd);

      const g = this.gdb;
      await g.send('-gdb-set pagination off');
      await g.send('-gdb-set confirm off');
      await g.send('-gdb-set width 0');
      await g.send('-gdb-set height 0');
      try { await g.send('-gdb-set mi-async on'); this.asyncMode = true; } catch {
        try { await g.send('-gdb-set target-async on'); this.asyncMode = true; } catch { this.asyncMode = false; }
      }
      try { await g.send('-enable-pretty-printing'); } catch { /* 老版本 */ }
      // 共享一份 <buildRoot>/cpviz.py，仅当缺失或变更时复制，避免每题重复拷贝
      const py = syncSharedScript(args.pythonScript, this.buildRoot);
      await g.console('source ' + py.replace(/\\/g, '/'));
      const cfg = await g.py('cpviz-config', {
        printerDirs: (args.printerDirs ?? []).map(p => p.replace(/\\/g, '/')),
        sentinels: args.sentinels ?? ['LLONG_MAX', 'INT_MAX', '0x3f3f3f3f', '0x3f3f3f3f3f3f3f3f'],
        count: args.defaultCount ?? 10, preview: args.defaultCount ?? 10,
        skipStd: args.skipStd !== false,
      });
      if (cfg.loaded?.some((s: string) => s.includes('失败'))) this.out('提示：' + cfg.loaded.join('；'));
      if (args.skipStd !== false && !cfg.skippedStd) {
        for (const c of ['skip -rfunction ^std::', 'skip -rfunction ^__gnu_cxx::', 'skip -gfile */include/c++/*', 'skip -gfile */bits/*']) {
          try { await g.console(c); } catch { /* 老版本 GDB 不支持 -gfile */ }
        }
      }
      if (process.platform === 'win32' && args.externalConsole) { try { await g.send('-gdb-set new-console on'); } catch { /* ignore */ } }
      await g.send('-file-exec-and-symbols ' + miQuote(b.exe.replace(/\\/g, '/')));
      await g.console('set environment CPVIZ_STDIN=' + this.inFile.replace(/\\/g, '/'));
      await g.console('set environment CPVIZ_STDOUT=' + this.outFile.replace(/\\/g, '/'));
      if (args.unbufferedStdout !== false) await g.console('set environment CPVIZ_UNBUFFERED=1');
      if (args.args?.length) await g.send('-exec-arguments ' + args.args.map(a => miQuote(a)).join(' '));
      this.launched = true;
      this.sendResponse(response);
      this.sendEvent(new InitializedEvent());
    } catch (e: any) {
      this.sendErrorResponse(response, { id: 1001, format: translateError(e?.message ?? String(e)), showUser: true });
      this.terminating = true;
      this.clearPauseTimer();
      this.gdb.kill();
      this.sendEvent(new TerminatedEvent());
    }
  }

  protected async configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse): Promise<void> {
    this.configured = true;
    this.sendResponse(response);
    try {
      if (this.args.record) await this.startRecording();
      else {
        if (this.userBpCount === 0 || this.args.stopAtEntry) await this.gdb.send('-break-insert -t main');
        await this.runInferior();
      }
    } catch (e: any) {
      this.out('启动失败：' + translateError(e.message), 'stderr');
      this.sendEvent(new TerminatedEvent());
    }
  }

  private async runInferior() {
    if (this.inferiorAlive) { try { await this.gdb.console('kill'); } catch { /* ignore */ } this.inferiorAlive = false; this.inferiorPid = undefined; }
    this.stopSnapCache.clear();
    this.outOffset = 0;
    this.outTruncated = false;
    this.outDecoder = new StringDecoder('utf8');
    try { fs.writeFileSync(this.outFile, ''); } catch { /* ignore */ }
    this.custom('cpviz/stdout', { text: '', append: false });
    this.phase = this.phase === 'startMain' ? 'startMain' : 'running';
    await this.gdb.send('-exec-run');
    this.inferiorAlive = true;
  }

  // ------------------------------------------------------------ 程序输出
  private flushStdout(final = false) {
    const emit = (text: string) => {
      if (!text) return;
      this.sendEvent(new OutputEvent(text, 'stdout'));
      this.custom('cpviz/stdout', { text, append: true });
    };
    let fd: number | undefined;
    try {
      const st = fs.statSync(this.outFile);
      if (st.size > this.outOffset) {
        if (this.outOffset >= MAX_STDOUT_EMIT_BYTES) {
          this.outOffset = st.size;
          if (!this.outTruncated) {
            this.outTruncated = true;
            emit(`\n…（输出超过 ${MAX_STDOUT_EMIT_BYTES / (1024 * 1024)} MiB，已截断显示；完整输出在 ${this.outFile}）\n`);
          }
        } else {
          fd = fs.openSync(this.outFile, 'r');
          const limit = Math.min(st.size, MAX_STDOUT_EMIT_BYTES);
          while (this.outOffset < limit) {
            const len = Math.min(limit - this.outOffset, 4 * 1024 * 1024);
            const buf = Buffer.alloc(len);
            const read = fs.readSync(fd, buf, 0, len, this.outOffset);
            if (!read) break;
            this.outOffset += read;
            emit(this.outDecoder.write(buf.subarray(0, read)));
          }
          if (st.size > MAX_STDOUT_EMIT_BYTES) {
            this.outOffset = st.size;
            if (!this.outTruncated) {
              this.outTruncated = true;
              emit(`\n…（输出超过 ${MAX_STDOUT_EMIT_BYTES / (1024 * 1024)} MiB，已截断显示；完整输出在 ${this.outFile}）\n`);
            }
          }
        }
      }
    } catch { /* 文件还不存在 */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    if (final) emit(this.outDecoder.end());
  }

  // ------------------------------------------------------------ 事件
  private onNotify(r: MIRecord) {
    if (r.cls === 'thread-group-started' && r.data?.pid) this.inferiorPid = parseInt(r.data.pid as string, 10);
    if (r.cls === 'thread-group-exited') { this.inferiorAlive = false; this.inferiorPid = undefined; }
    if (r.cls === 'breakpoint-modified' && r.data?.bkpt) {
      const rawBk = r.data.bkpt;
      const bk = (Array.isArray(rawBk) ? rawBk[0] : rawBk) as MITuple | undefined;
      const id = bk?.number as string | undefined;
      const previous = id ? this.bpStates.get(id) : undefined;
      if (bk && id && previous) {
        const bp = this.breakpointFromGdb(bk, previous.line);
        this.bpStates.set(id, bp);
        this.userBpCount = [...this.bpStates.values()].filter(b => b.verified).length;
        this.sendEvent(new BreakpointEvent('changed', bp));
      }
    }
  }

  private async onExec(r: MIRecord) {
    if (r.cls === 'running') {
      this.stopSnapCache.clear();
      if (this.phase === 'stopped') this.phase = 'running';
      this.custom('cpviz/running', { phase: this.phase });
      return;
    }
    if (r.cls !== 'stopped') return;
    this.clearPauseTimer();
    const d = r.data ?? {};
    const reason = (d.reason as string) ?? '';
    const thread = parseInt((d['thread-id'] as string) ?? '1', 10) || 1;
    this.stopThread = thread;
    this.frames.clear();
    this.vars.reset();
    this.stopSnapCache.clear();
    try {
      if (reason.startsWith('exited')) {
        await this.onExited(reason === 'exited' ? parseInt(d['exit-code'] as string, 8) : 0, reason === 'exited-signalled' ? (d['signal-name'] as string) : undefined);
        return;
      }
      if (this.phase === 'startMain' && this.startAction) {
        // main 之前（全局静态构造阶段）发生异常/信号时不要吞掉崩溃，直接停下报告
        if (reason === 'signal-received') {
          this.startAction = null;
          this.phase = 'stopped';
          await this.enableUserBps(true);
          this.flushStdout();
          this.sendStoppedSignal(thread, d['signal-name'] as string);
          return;
        }
        const act = this.startAction;
        this.startAction = null;
        if (act.kind === 'record') {
          const timeoutMs = Math.max(30000, ((this.args.maxSeconds ?? 10) + 15) * 1000);
          await this.gdb.py('cpviz-trace-start', {
            mode: 'record', out: this.traceFile.replace(/\\/g, '/'), maxSteps: this.args.maxSteps ?? 50000,
            maxSeconds: this.args.maxSeconds ?? 10, subs: this.args.subs ?? {},
          }, timeoutMs);
          this.phase = 'recording';
          this.custom('cpviz/recording', { started: true });
        } else {
          const replayArgs: Record<string, unknown> = { mode: 'replay', target: act.target };
          if (act.targetLine !== undefined) replayArgs.targetLine = act.targetLine;
          if (act.targetHitCount !== undefined) replayArgs.targetHitCount = act.targetHitCount;
          if (act.expectLine !== undefined) replayArgs.expectLine = act.expectLine;
          if (act.expectFunc !== undefined) replayArgs.expectFunc = act.expectFunc;
          if (act.expectDepth !== undefined) replayArgs.expectDepth = act.expectDepth;
          await this.gdb.py('cpviz-trace-start', replayArgs, 30000);
          this.replayTarget = act.target;
          this.phase = 'replaying';
        }
        await this.gdb.send('-exec-continue');
        return;
      }
      if (this.phase === 'recording') {
        const info = await this.finishRecording();
        const sig = reason === 'signal-received' ? (d['signal-name'] as string) : undefined;
        this.phase = 'stopped';
        this.flushStdout();
        if (sig) this.sendStoppedSignal(thread, sig);
        else this.sendStopped(thread, 'pause', `录制达到上限（${info.reason === 'maxSeconds' ? '时间' : '步数'}），停在第 ${info.count} 步`);
        return;
      }
      if (this.phase === 'replaying') {
        const st = await this.gdb.py('cpviz-trace-status', {});
        await this.gdb.py('cpviz-trace-clear', {});
        await this.enableUserBps(true);
        this.phase = 'stopped';
        this.flushStdout();
        if (!st.done && reason === 'signal-received') { this.sendStoppedSignal(thread, d['signal-name'] as string); return; }
        const desc = st.diverged
          ? `重放第 ${this.replayTarget} 步出现偏差（预期 ${st.expectFunc ?? '?'}:${st.expectLine ?? '?'}，实际 ${st.actualFunc ?? '?'}:${st.actualLine ?? '?'}）`
          : `已回放到第 ${this.replayTarget} 步`;
        if (st.diverged) this.out(desc + '。程序可能依赖随机数、时间或未定义行为。', 'stderr');
        this.sendStopped(thread, 'step', desc);
        this.custom('cpviz/replayed', {
          step: this.replayTarget, done: st.done, diverged: !!st.diverged,
          actualLine: st.actualLine, actualFunc: st.actualFunc, actualDepth: st.actualDepth,
          expectLine: st.expectLine, expectFunc: st.expectFunc,
        });
        return;
      }
      this.phase = 'stopped';
      this.flushStdout();
      const sigName = d['signal-name'] as string;
      if (reason === 'signal-received' && !(this.pauseRequested && (sigName === 'SIGINT' || sigName === 'SIGTRAP' || sigName === '0'))) {
        this.pauseRequested = false;
        this.sendStoppedSignal(thread, sigName);
        return;
      }
      if (this.pauseRequested) { this.pauseRequested = false; this.sendStopped(thread, 'pause', '已暂停'); return; }
      const map: Record<string, string> = {
        'breakpoint-hit': 'breakpoint', 'end-stepping-range': 'step', 'function-finished': 'step',
        'location-reached': 'step', 'watchpoint-trigger': 'data breakpoint',
      };
      this.sendStopped(thread, map[reason] ?? 'pause');
    } catch (e: any) {
      this.out('处理停止事件出错：' + translateError(e.message), 'stderr');
      this.phase = 'stopped';
      this.sendStopped(thread, 'pause');
    }
  }

  private sendStopped(thread: number, reason: string, description?: string) {
    const ev = new StoppedEvent(reason, thread) as DebugProtocol.StoppedEvent;
    ev.body.allThreadsStopped = true;
    if (description) { ev.body.description = description; ev.body.text = description; }
    this.sendEvent(ev);
    this.custom('cpviz/stopped', { thread, reason, description });
  }

  private sendStoppedSignal(thread: number, sig: string) {
    const text = SIGNALS[sig] ?? `收到信号 ${sig}`;
    this.sendStopped(thread, 'exception', text);
    this.out(text, 'important');
  }

  private async onExited(code: number, signal?: string) {
    this.clearPauseTimer();
    this.inferiorAlive = false;
    this.inferiorPid = undefined;
    this.flushStdout(true);
    if (this.phase === 'recording') {
      const info = await this.finishRecording();
      this.phase = 'exited';
      this.out(`录制完成：${info.count} 步。可以在 CP-VIZ 面板拖动时间线回看，或“重放到此步”。`);
      // 通知 VS Code 被调进程已退出（但不发 TerminatedEvent，以保留会话供随时重放）
      this.sendEvent(new ExitedEvent(code));
      return;
    }
    if (this.phase === 'replaying') {
      try { await this.gdb.py('cpviz-trace-clear', {}); } catch { /* ignore */ }
      await this.enableUserBps(true);
      this.phase = 'exited';
      this.out(`程序在到达第 ${this.replayTarget} 步之前就结束了。程序的行为可能依赖随机数或时间，请改成固定种子后重新录制。`, 'stderr');
      this.custom('cpviz/replayed', { step: this.replayTarget, done: false, diverged: true });
      this.sendEvent(new ExitedEvent(code));
      return;
    }
    this.phase = 'exited';
    if (signal) this.out(`程序被信号 ${signal} 终止：${SIGNALS[signal] ?? ''}`, 'stderr');
    else this.out(`程序已结束，返回值 ${code}${code !== 0 ? '（非 0：可能是 main 末尾 return 了其他值，或异常退出）' : ''}`);
    this.custom('cpviz/exited', { code, signal });
    if (this.traceLoaded) {
      this.sendEvent(new ExitedEvent(code));
      return;    // 有轨迹时保留会话，便于回放
    }
    this.sendEvent(new ExitedEvent(code));
    this.sendEvent(new TerminatedEvent());
  }

  // ------------------------------------------------------------ 录制与回放
  private async disableUserBps() {
    const ids = [...this.bps.values()].flat();
    if (ids.length) { try { await this.gdb.send('-break-disable ' + ids.join(' ')); } catch { /* ignore */ } }
  }

  private async enableUserBps(_after: boolean) {
    const ids = [...this.bps.values()].flat();
    if (ids.length) { try { await this.gdb.send('-break-enable ' + ids.join(' ')); } catch { /* ignore */ } }
  }

  async startRecording() {
    this.traceLoaded = true;
    this.startAction = { kind: 'record' };
    this.phase = 'startMain';
    try { fs.unlinkSync(this.traceFile); } catch { /* ignore */ }
    await this.disableUserBps();
    await this.gdb.send('-break-insert -t main');
    await this.runInferior();
    this.sendEvent(new ContinuedEvent(1, true));
  }

  private async finishRecording(): Promise<{ count: number; reason: string; truncated: boolean }> {
    let st: any = {};
    try { st = await this.gdb.py('cpviz-trace-status', {}); } catch { /* ignore */ }
    try { await this.gdb.py('cpviz-trace-clear', { reason: st.reason ?? 'stopped' }); } catch { /* ignore */ }
    await this.enableUserBps(true);
    const info = { count: st.count ?? 0, reason: st.reason ?? 'exit', truncated: !!st.truncated };
    this.custom('cpviz/traceReady', { file: this.traceFile, ...info, errors: st.errors ?? 0, lastError: st.lastError });
    return info;
  }

  async replayTo(req: number | { step: number; targetLine?: number; targetHitCount?: number; expectLine?: number; expectFunc?: string; expectDepth?: number }) {
    const step = typeof req === 'number' ? req : req.step;
    const opts: { targetLine?: number; targetHitCount?: number; expectLine?: number; expectFunc?: string; expectDepth?: number } =
      typeof req === 'number' ? {} : req;
    this.traceLoaded = true;
    this.startAction = {
      kind: 'replay', target: step,
      targetLine: opts.targetLine, targetHitCount: opts.targetHitCount,
      expectLine: opts.expectLine, expectFunc: opts.expectFunc, expectDepth: opts.expectDepth,
    };
    this.phase = 'startMain';
    await this.disableUserBps();
    await this.gdb.send('-break-insert -t main');
    await this.runInferior();
    this.sendEvent(new ContinuedEvent(1, true));
  }

  // ------------------------------------------------------------ 断点
  private breakpointFromGdb(bk: MITuple, fallbackLine?: number): DebugProtocol.Breakpoint {
    const verified = bk.addr !== '<PENDING>' && bk.pending === undefined;
    const line = bk.line ? parseInt(bk.line as string, 10) : fallbackLine;
    const bp = new Breakpoint(verified, line) as DebugProtocol.Breakpoint;
    bp.id = parseInt(bk.number as string, 10);
    if (!verified) bp.message = '当前程序尚未找到这个断点位置';
    return bp;
  }

  protected async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments): Promise<void> {
    const rawPath = args.source.path ?? args.source.name ?? '';
    const bpKey = args.source.path ? normalizePathKey(args.source.path) : path.basename(rawPath).toLowerCase();
    // ASCII 全路径可消除同名头文件/源文件冲突；含非 ASCII 时回退 basename 兼容 Windows GDB
    const gdbFile = args.source.path && isAscii(args.source.path) ? args.source.path.replace(/\\/g, '/') : path.basename(rawPath);
    const old = this.bps.get(bpKey) ?? [];
    if (old.length) { try { await this.gdb.send('-break-delete ' + old.join(' ')); } catch { /* ignore */ } }
    for (const id of old) this.bpStates.delete(id);
    const ids: string[] = [];
    const result: DebugProtocol.Breakpoint[] = [];
    for (const b of args.breakpoints ?? []) {
      let cmd = '-break-insert -f';
      if (b.condition) cmd += ' -c ' + miQuote(b.condition);
      if (b.hitCondition) {
        const hm = /^(?:==|>=)?\s*(\d+)$/.exec(b.hitCondition.trim());
        if (hm) cmd += ' -i ' + Math.max(0, parseInt(hm[1], 10) - 1);
      }
      cmd += ' ' + miQuote(`${gdbFile}:${b.line}`);
      try {
        const r = await this.gdb.send(cmd);
        const rawBk = r.data.bkpt;
        const bk = (Array.isArray(rawBk) ? rawBk[0] : rawBk) as MITuple | undefined;
        const id = bk?.number as string | undefined;
        if (!bk || !id) throw new Error('GDB 返回了无效的断点信息');
        ids.push(id);
        const bp = this.breakpointFromGdb(bk, b.line);
        this.bpStates.set(id, bp);
        result.push(bp);
        if (this.phase === 'recording' || this.phase === 'replaying' || this.phase === 'startMain') {
          try { await this.gdb.send('-break-disable ' + id); } catch { /* ignore */ }
        }
      } catch (e: any) {
        const bp = new Breakpoint(false, b.line) as DebugProtocol.Breakpoint;
        bp.message = translateError(e.message);
        result.push(bp);
      }
    }
    this.bps.set(bpKey, ids);
    this.userBpCount = [...this.bpStates.values()].filter(b => b.verified).length;
    response.body = { breakpoints: result };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ 线程与调用栈
  protected async threadsRequest(response: DebugProtocol.ThreadsResponse): Promise<void> {
    const threads: Thread[] = [];
    if (this.inferiorAlive && this.phase === 'stopped') {
      try {
        const r = await this.gdb.send('-thread-info');
        for (const t of (r.data.threads as MITuple[]) ?? []) {
          threads.push(new Thread(parseInt(t.id as string, 10), (t.name as string) || `线程 ${t.id}`));
        }
      } catch { /* ignore */ }
    }
    if (!threads.length) threads.push(new Thread(1, 'main'));
    response.body = { threads };
    this.sendResponse(response);
  }

  private sourceFor(file?: string, fullname?: string): Source | undefined {
    if (!file && !fullname) return undefined;
    const base = path.basename((fullname || file)!.replace(/\\/g, '/'));
    if (base === this.sourceBase) return new Source(this.sourceBase, this.args.sourceFile);
    if (fullname && fs.existsSync(fullname)) {
      const s = new Source(base, fullname) as DebugProtocol.Source;
      s.presentationHint = 'deemphasize';
      return s as Source;
    }
    return undefined;
  }

  protected async stackTraceRequest(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments): Promise<void> {
    const start = args.startFrame ?? 0;
    const levels = args.levels && args.levels > 0 ? args.levels : 50;
    const frames: StackFrame[] = [];
    let total: number | undefined;
    try {
      const d = await this.gdb.send(`-stack-info-depth --thread ${args.threadId}`);
      total = parseInt(d.data.depth as string, 10);
      if (!Number.isInteger(total) || total < 0) throw new Error('GDB 返回了无效的调用栈深度');
      let list: any[] = [];
      if (start < total) {
        const end = Math.min(total - 1, start + levels - 1);
        const r = await this.gdb.send(`-stack-list-frames --thread ${args.threadId} ${start} ${end}`);
        if (Array.isArray(r.data.stack)) list = r.data.stack;
      }
      for (const item of list) {
        const f = (item.frame ?? item) as MITuple;
        const level = parseInt(f.level as string, 10);
        const id = this.nextFrameId++;
        this.frames.set(id, { thread: args.threadId, level });
        const src = this.sourceFor(f.file as string, f.fullname as string);
        const line = f.line ? parseInt(f.line as string, 10) : 0;
        const name = (f.func as string) || (f.addr as string) || '??';
        const sf = new StackFrame(id, name, src, line, 1) as DebugProtocol.StackFrame;
        if (!src) sf.presentationHint = 'subtle';
        frames.push(sf as StackFrame);
      }
    } catch (e: any) {
      this.out('读取调用栈失败：' + translateError(e.message), 'stderr');
    }
    response.body = { stackFrames: frames, totalFrames: total ?? frames.length };
    this.sendResponse(response);
  }

  private async selectThread(thread: number) {
    try { await this.gdb.send('-thread-select ' + thread); } catch { /* ignore */ }
  }

  protected scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments): void {
    const f = this.frames.get(args.frameId) ?? { thread: this.stopThread, level: 0 };
    const scopes: DebugProtocol.Scope[] = [
      new Scope('局部变量', this.vars.create({ ...f, scope: 'local' }), false),
      new Scope('全局变量', this.vars.create({ ...f, scope: 'global' }), false),
    ];
    scopes[0].presentationHint = 'locals';
    response.body = { scopes };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------ 变量
  private toVariable(m: any, parent: VarRef, step?: unknown[] | null, rootName?: string, rootScope?: VarRef['rootScope']): DebugProtocol.Variable {
    const value = m.inf ? `${m.value}（${m.inf}）` : (m.value ?? '');
    const v: DebugProtocol.Variable = { name: m.name, value, type: m.type || undefined, variablesReference: 0 };
    if (m.expandable) {
      const ref: VarRef = {
        thread: parent.thread, level: parent.level, kind: m.kind, size: m.size,
        root: rootName ?? parent.root, rootScope: rootScope ?? parent.rootScope,
        path: step ? [...(parent.path ?? []), step] : [...(parent.path ?? [])],
      };
      v.variablesReference = this.vars.create(ref);
      if (m.kind === 'pair' || m.kind === 'struct' || m.kind === 'tuple') v.namedVariables = undefined;
    }
    if (rootName && !step) v.evaluateName = rootName;
    return v;
  }

  protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments): Promise<void> {
    const ref = this.vars.get(args.variablesReference);
    const out: DebugProtocol.Variable[] = [];
    if (!ref || this.phase !== 'stopped') { response.body = { variables: out }; this.sendResponse(response); return; }
    try {
      await this.selectThread(ref.thread);
      if (ref.scope) {
        const cacheKey = `${ref.thread}:${ref.level}:${ref.scope}`;
        let snap = this.stopSnapCache.get(cacheKey);
        if (!snap) {
          snap = await this.gdb.py('cpviz-snapshot', { frame: ref.level, globals: ref.scope === 'global' });
          this.stopSnapCache.set(cacheKey, snap);
          if (ref.scope === 'global' && snap?.locals) {
            this.stopSnapCache.set(`${ref.thread}:${ref.level}:local`, snap);
          }
        }
        const list = ref.scope === 'global' ? snap.globals : snap.locals;
        for (const m of list) out.push(this.toVariable(m, { thread: ref.thread, level: ref.level, path: [] }, null, m.name, ref.scope));
      } else {
        const count = this.args.defaultCount ?? 10;
        const isSeq = SEQ_KINDS.has(ref.kind ?? '');
        let start = 0, n = 200;
        if (ref.rangeStart !== undefined) {
          start = ref.rangeStart + (args.start ?? 0);
          n = args.count ?? Math.min(100, (ref.rangeEnd ?? start) - start);
        } else if (isSeq) {
          n = count;
        }
        const r = await this.gdb.py('cpviz-children', {
          frame: ref.level, root: ref.root, scope: ref.rootScope === 'expr' ? undefined : ref.rootScope,
          path: ref.path ?? [], start, count: n,
        });
        for (const c of r.children) out.push(this.toVariable(c, ref, c.step));
        const size = r.size as number | null;
        if (ref.rangeStart === undefined && isSeq && size !== null && size > count) {
          const more: VarRef = { ...ref, rangeStart: count, rangeEnd: size };
          const restN = size - count;
          out.push({
            name: `[${count}..${size - 1}]`,
            value: `还有 ${restN} 项，展开后分段读取（也可以在 CP-VIZ 面板翻页或用查询栏）`,
            variablesReference: this.vars.create(more),
            indexedVariables: restN,
            presentationHint: { kind: 'virtual' },
          });
        }
      }
    } catch (e: any) {
      out.push({ name: '错误', value: translateError(e.message), variablesReference: 0 });
    }
    response.body = { variables: out };
    this.sendResponse(response);
  }

  protected async setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments): Promise<void> {
    const ref = this.vars.get(args.variablesReference);
    try {
      if (!ref?.scope) throw new Error('只能修改局部或全局的标量变量');
      await this.selectThread(ref.thread);
      const r = await this.gdb.py('cpviz-set-variable', {
        frame: ref.level, scope: ref.scope, name: args.name, value: args.value,
      });
      this.stopSnapCache.clear();
      response.body = { value: r.text ?? r.value };
      this.sendResponse(response);
    } catch (e: any) {
      this.sendErrorResponse(response, { id: 1003, format: translateError(e.message), showUser: true });
    }
  }

  // ------------------------------------------------------------ 求值
  protected async evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments): Promise<void> {
    const f = (args.frameId && this.frames.get(args.frameId)) || { thread: this.stopThread, level: 0 };
    const expr = args.expression.trim();
    try {
      if (args.context === 'repl' && (expr.startsWith('`') || expr.startsWith('-exec '))) {
        const cmd = expr.startsWith('`') ? expr.slice(1) : expr.slice(6);
        const r = await this.gdb.console(cmd);
        response.body = { result: r.console.trimEnd() || '（无输出）', variablesReference: 0 };
        this.sendResponse(response);
        return;
      }
      if (this.phase !== 'stopped') throw new Error('程序没有停下，无法求值');
      await this.selectThread(f.thread);
      const r = await this.gdb.py('cpviz-eval', { frame: f.level, expr });
      const value = r.inf ? `${r.text}（${r.inf}）` : (r.text ?? r.value ?? '');
      let ref = 0;
      if (r.expandable) ref = this.vars.create({ thread: f.thread, level: f.level, root: expr, rootScope: 'expr', path: [], kind: r.kind, size: r.size });
      response.body = { result: value, type: r.type, variablesReference: ref };
      this.sendResponse(response);
    } catch (e: any) {
      this.sendErrorResponse(response, { id: 1002, format: translateError(e.message), showUser: false });
    }
  }

  // ------------------------------------------------------------ 执行控制
  private async exec(response: DebugProtocol.Response, cmd: string) {
    try {
      this.stopSnapCache.clear();
      this.phase = 'running';
      await this.gdb.send(cmd);
      this.sendResponse(response);
    } catch (e: any) {
      this.phase = 'stopped';
      this.sendErrorResponse(response, { id: 1004, format: translateError(e.message), showUser: true });
    }
  }

  protected continueRequest(response: DebugProtocol.ContinueResponse, _args: DebugProtocol.ContinueArguments): void {
    response.body = { allThreadsContinued: true };
    if (this.phase === 'exited') {
      this.sendErrorResponse(response, { id: 1005, format: '程序已经结束。可以在 CP-VIZ 面板“重放到此步”，或重新开始调试。', showUser: true });
      return;
    }
    void this.exec(response, `-exec-continue`);
  }
  protected nextRequest(response: DebugProtocol.NextResponse, args: DebugProtocol.NextArguments): void { void this.exec(response, `-exec-next --thread ${args.threadId}`); }
  protected stepInRequest(response: DebugProtocol.StepInResponse, args: DebugProtocol.StepInArguments): void { void this.exec(response, `-exec-step --thread ${args.threadId}`); }
  protected stepOutRequest(response: DebugProtocol.StepOutResponse, args: DebugProtocol.StepOutArguments): void { void this.exec(response, `-exec-finish --thread ${args.threadId}`); }

  protected async pauseRequest(response: DebugProtocol.PauseResponse): Promise<void> {
    this.sendResponse(response);
    this.pauseRequested = true;
    this.clearPauseTimer();
    if (this.asyncMode) {
      this.gdb.sendNow('-exec-interrupt');
      // 某些 Windows 版 GDB 接受了 mi-async 却无法中断死循环：600ms 后改用 DebugBreakProcess
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = undefined;
        if (this.phase === 'running' || this.phase === 'recording' || this.phase === 'replaying') {
          void this.interruptFallback();
        }
      }, 600);
      return;
    }
    void this.interruptFallback();
  }

  private async interruptFallback() {
    const pid = this.inferiorPid;
    if (!pid || !this.inferiorAlive) return;
    if (process.platform === 'win32') {
      const helper = this.breakHelperPromise ? await this.breakHelperPromise : null;
      if (!this.inferiorAlive || this.inferiorPid !== pid) return;
      if (helper && fs.existsSync(helper)) {
        try {
          const p = spawn(helper, [String(pid)], { windowsHide: true, stdio: 'ignore' });
          p.on('error', () => { /* ignore */ });
          return;
        } catch { /* fall through to PowerShell */ }
      }
      const ps = `$s='[DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int a,bool b,int c);[DllImport("kernel32.dll")] public static extern bool DebugBreakProcess(IntPtr h);[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);';` +
        `$t=Add-Type -MemberDefinition $s -Name K -Namespace W -PassThru;$h=$t::OpenProcess(0x1F0FFF,$false,${pid});if($h -ne [IntPtr]::Zero){[void]$t::DebugBreakProcess($h);[void]$t::CloseHandle($h)}`;
      try {
        const p = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: 'ignore' });
        p.on('error', () => { /* ignore */ });
      } catch { /* ignore */ }
    } else {
      try { process.kill(pid, 'SIGINT'); } catch { /* ignore */ }
    }
  }

  protected async terminateRequest(response: DebugProtocol.TerminateResponse): Promise<void> {
    await this.stopAll();
    this.sendResponse(response);
    this.sendEvent(new TerminatedEvent());
  }

  protected async disconnectRequest(response: DebugProtocol.DisconnectResponse): Promise<void> {
    await this.stopAll();
    this.sendResponse(response);
  }

  private async stopAll() {
    if (this.terminating) return;
    this.terminating = true;
    this.clearPauseTimer();
    const gdbPid = this.gdb.pid;
    const infPid = this.inferiorPid;
    try {
      if (this.phase === 'running' || this.phase === 'recording' || this.phase === 'replaying') {
        if (this.asyncMode) this.gdb.sendNow('-exec-interrupt');
        else void this.interruptFallback();
      }
      if (this.inferiorAlive) {
        await Promise.race([this.gdb.console('kill', 300), new Promise(r => setTimeout(r, 300))]);
      }
      await Promise.race([this.gdb.send('-gdb-exit', 300), new Promise(r => setTimeout(r, 300))]);
    } catch { /* ignore */ }
    if (process.platform === 'win32') {
      // 强制清理进程树，防止 Windows 下孤儿 prog.exe 占满 CPU 或锁住 .exe 文件
      if (infPid && this.inferiorAlive) {
        try { const p = spawn('taskkill', ['/F', '/PID', String(infPid)], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => {}); } catch { /* ignore */ }
      }
      if (gdbPid && !this.gdb.exited) {
        try { const p = spawn('taskkill', ['/F', '/T', '/PID', String(gdbPid)], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => {}); } catch { /* ignore */ }
      }
      this.gdb.kill(100);
    } else {
      this.gdb.kill(300);
    }
    this.inferiorAlive = false;
    this.inferiorPid = undefined;
  }

  // ------------------------------------------------------------ 自定义请求（CP-VIZ 面板用）
  protected async customRequest(command: string, response: DebugProtocol.Response, args: any): Promise<void> {
    try {
      const f: FrameRef = (args?.frameId && this.frames.get(args.frameId)) || { thread: args?.thread ?? this.stopThread, level: args?.level ?? 0 };
      switch (command) {
        case 'cpviz/status':
          response.body = { phase: this.phase, exe: this.build?.exe, buildDir: this.buildDir, traceFile: this.traceFile, sourceFile: this.args?.sourceFile, inFile: this.inFile, outFile: this.outFile };
          break;
        case 'cpviz/panel':
          if (this.phase !== 'stopped') throw new Error('程序没有停下');
          await this.selectThread(f.thread);
          response.body = await this.gdb.py('cpviz-panel', { frame: f.level, count: args?.count ?? this.args.defaultCount ?? 10, offsets: args?.offsets ?? {}, shapes: args?.shapes ?? {} });
          break;
        case 'cpviz/window':
          if (this.phase !== 'stopped') throw new Error('程序没有停下');
          await this.selectThread(f.thread);
          response.body = await this.gdb.py('cpviz-window', { ...args, frame: f.level });
          break;
        case 'cpviz/eval':
          if (this.phase !== 'stopped') throw new Error(this.phase === 'exited' ? '程序已经结束。轨迹里的值可以直接查；要查任意变量，请先“重放到此步”。' : '程序没有停下，无法求值');
          await this.selectThread(f.thread);
          response.body = await this.gdb.py('cpviz-eval', { frame: f.level, expr: args.expr });
          break;
        case 'cpviz/record':
          if (args?.maxSteps) this.args.maxSteps = args.maxSteps;
          if (args?.maxSeconds) this.args.maxSeconds = args.maxSeconds;
          if (args?.subs) this.args.subs = args.subs;
          await this.startRecording();
          response.body = { ok: true };
          break;
        case 'cpviz/replayTo':
          await this.replayTo({
            step: Math.max(0, args.step | 0),
            targetLine: typeof args?.targetLine === 'number' ? args.targetLine : undefined,
            targetHitCount: typeof args?.targetHitCount === 'number' ? args.targetHitCount : undefined,
            expectLine: typeof args?.expectLine === 'number' ? args.expectLine : undefined,
            expectFunc: typeof args?.expectFunc === 'string' ? args.expectFunc : undefined,
            expectDepth: typeof args?.expectDepth === 'number' ? args.expectDepth : undefined,
          });
          response.body = { ok: true };
          break;
        case 'cpviz/gdb': {
          const r = await this.gdb.console(args.command);
          response.body = { output: r.console };
          break;
        }
        default:
          super.customRequest(command, response, args);
          return;
      }
      this.sendResponse(response);
    } catch (e: any) {
      this.sendErrorResponse(response, { id: 1100, format: translateError(e.message), showUser: false });
    }
  }
}

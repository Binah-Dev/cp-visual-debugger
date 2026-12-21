import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CpvizDebugSession } from './adapter';
import { buildDirFor, compile, defaultBuildRoot, Diag, exeNameFor } from './build';
import { cphChoice, describe, findCandidates, findCph, InputChoice, InputManager } from './inputs';
import { PanelProvider, PanelSink } from './panel';
import { pointerVars, scanSubscripts, SubTable } from './subscripts';
import { checkGdb, normalizePathKey, printerDirs, resolveCompiler, resolveGdb } from './toolchain';
import { TraceState, TraceStore } from './trace';

const CPP_LANGS = new Set(['cpp', 'c']);
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UI_STDOUT = 200000;
const MAX_STDERR_CHARS = 16384;
const PREVIEW_MAX_CHARS = 200;

export type DiffMode = 'token' | 'exact' | 'float';

export interface DiffResult {
  ok: boolean;
  diffLine?: number;
  diffActual?: string;
  diffExpected?: string;
}

export interface DecodedExit {
  ok: boolean;
  reason?: string;
}

export interface RunAllCaseResult {
  id: number | string;
  idx: number;
  verdict: 'AC' | 'WA' | 'TLE' | 'RE' | 'SKIP' | 'RUN';
  ms?: number;
  exitCode?: number;
  signal?: string;
  stdoutPreview?: string;
  expectedPreview?: string;
  diffLine?: number;
  diffActual?: string;
  diffExpected?: string;
}

export interface RunAllPayload {
  type: 'runAllResult';
  source: string;
  running: boolean;
  compileMs?: number;
  flags?: string;
  error?: string;
  cases: RunAllCaseResult[];
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function cfg<T>(key: string, def: T): T {
  return vscode.workspace.getConfiguration('cpviz').get<T>(key, def);
}

function truncateText(s: string, max = PREVIEW_MAX_CHARS): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function readBoundedUtf8(file: string, maxBytes: number): { text: string; truncated: boolean; size: number } {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { return { text: '', truncated: false, size: 0 }; }
  const toRead = Math.min(st.size, maxBytes);
  if (toRead <= 0) return { text: '', truncated: false, size: st.size };
  const buf = Buffer.alloc(toRead);
  const fd = fs.openSync(file, 'r');
  try {
    const n = fs.readSync(fd, buf, 0, toRead, 0);
    return { text: buf.subarray(0, n).toString('utf8'), truncated: st.size > maxBytes, size: st.size };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function killProcessTree(proc: ChildProcess): void {
  if (process.platform === 'win32' && proc.pid) {
    try {
      const tk = spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => { /* ignore */ });
    } catch { /* ignore */ }
  }
  try { proc.kill('SIGKILL'); } catch { try { proc.kill(); } catch { /* ignore */ } }
}

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function decodeExitCode(code: number | null, signal?: NodeJS.Signals | string | null): DecodedExit {
  if (signal) {
    const sigMap: Record<string, string> = {
      SIGSEGV: 'SIGSEGV（段错误 / 越界访问）',
      SIGFPE: 'SIGFPE（除零或算术异常）',
      SIGABRT: 'SIGABRT（断言失败或 abort）',
      SIGILL: 'SIGILL（非法指令）',
      SIGBUS: 'SIGBUS（总线错误）',
      SIGKILL: 'SIGKILL（被系统终止）',
    };
    return { ok: false, reason: sigMap[signal] ?? `信号 ${signal}` };
  }
  if (code === 0) return { ok: true };
  if (code === null || code === undefined) return { ok: false, reason: '进程异常终止' };
  const u = code >>> 0;
  switch (u) {
    case 0xC0000005: return { ok: false, reason: 'SIGSEGV / 访问违规 (0xC0000005)' };
    case 0xC00000FD: return { ok: false, reason: '栈溢出 Stack Overflow (0xC00000FD)' };
    case 0xC0000094: return { ok: false, reason: '整数除零 (0xC0000094)' };
    case 0xC0000409: return { ok: false, reason: '安全检查失败 / Abort (0xC0000409)' };
    case 0xC000001D: return { ok: false, reason: '非法指令 SIGILL (0xC000001D)' };
    default:
      if (code === 3) return { ok: false, reason: 'abort / 断言失败（退出码 3）' };
      return { ok: false };
  }
}

interface TokenPos { tok: string; line: number; }

function tokenizeWithLines(text: string): TokenPos[] {
  const out: TokenPos[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const matches = lines[i].match(/\S+/g);
    if (!matches) continue;
    for (const tok of matches) out.push({ tok, line: i + 1 });
  }
  return out;
}

export function diffOutput(actual: string, expected: string, mode: DiffMode = 'token', floatEps = 1e-6): DiffResult {
  const normLines = (s: string) => s.replace(/\r/g, '').split('\n').map(l => l.trimEnd());
  const trimTrailingEmpty = (ls: string[]) => {
    let end = ls.length;
    while (end > 0 && ls[end - 1] === '') end--;
    return ls.slice(0, end);
  };
  const al = trimTrailingEmpty(normLines(actual));
  const el = trimTrailingEmpty(normLines(expected));

  if (mode === 'exact') {
    const n = Math.max(al.length, el.length);
    for (let i = 0; i < n; i++) {
      if (al[i] !== el[i]) {
        return {
          ok: false,
          diffLine: i + 1,
          diffExpected: el[i] !== undefined ? truncateText(el[i]) : '（没有这一行）',
          diffActual: al[i] !== undefined ? truncateText(al[i]) : '（没有这一行）',
        };
      }
    }
    return { ok: true };
  }

  const at = tokenizeWithLines(actual);
  const et = tokenizeWithLines(expected);
  const eps = Number.isFinite(floatEps) && floatEps >= 0 ? floatEps : 1e-6;
  const maxT = Math.max(at.length, et.length);
  for (let i = 0; i < maxT; i++) {
    const a = at[i];
    const e = et[i];
    if (a && e) {
      if (a.tok === e.tok) continue;
      if (mode === 'float' && NUMERIC_RE.test(a.tok) && NUMERIC_RE.test(e.tok)) {
        const av = Number(a.tok);
        const ev = Number(e.tok);
        if (Number.isFinite(av) && Number.isFinite(ev) && Math.abs(av - ev) <= eps * Math.max(1, Math.abs(ev))) {
          continue;
        }
      }
    }
    // 先尝试按行定位首个差异行（更直观），若行文本都被合并空白掩盖则回落到 token 所在行
    const lineNo = (() => {
      const n = Math.max(al.length, el.length);
      for (let li = 0; li < n; li++) {
        const alToks = (al[li] ?? '').trim().split(/\s+/).filter(Boolean);
        const elToks = (el[li] ?? '').trim().split(/\s+/).filter(Boolean);
        if (alToks.length !== elToks.length) return li + 1;
        for (let k = 0; k < alToks.length; k++) {
          if (alToks[k] === elToks[k]) continue;
          if (mode === 'float' && NUMERIC_RE.test(alToks[k]) && NUMERIC_RE.test(elToks[k])) {
            const av = Number(alToks[k]), ev = Number(elToks[k]);
            if (Number.isFinite(av) && Number.isFinite(ev) && Math.abs(av - ev) <= eps * Math.max(1, Math.abs(ev))) continue;
          }
          return li + 1;
        }
      }
      return e?.line ?? a?.line ?? 1;
    })();
    const eLine = el[lineNo - 1];
    const aLine = al[lineNo - 1];
    return {
      ok: false,
      diffLine: lineNo,
      diffExpected: eLine !== undefined ? truncateText(eLine) : (e ? truncateText(e.tok) : '（没有这一行）'),
      diffActual: aLine !== undefined ? truncateText(aLine) : (a ? truncateText(a.tok) : '（没有这一行）'),
    };
  }
  return { ok: true };
}

export function compareOutput(
  actual: string,
  expected: string,
  name: string,
  mode: DiffMode = 'token',
  floatEps = 1e-6,
): ['sys' | 'err', string] {
  const res = diffOutput(actual, expected, mode, floatEps);
  if (res.ok) return ['sys', `与 ${name} 比对：答案正确`];
  if (res.diffLine !== undefined) {
    return ['err', `与 ${name} 比对：答案错误。第 ${res.diffLine} 行\n  期望：${res.diffExpected ?? '（没有这一行）'}\n  实际：${res.diffActual ?? '（没有这一行）'}`];
  }
  return ['err', `与 ${name} 比对：答案错误`];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeFrameKey(frame: any, frameId?: number): string | undefined {
  if (frame && typeof frame === 'object') {
    const fn = frame.func ?? frame.fn ?? '';
    const lvl = frame.level ?? frameId ?? 0;
    return `${fn}:${lvl}`;
  }
  return frameId !== undefined ? `frame:${frameId}` : undefined;
}

class Controller implements vscode.DebugConfigurationProvider, vscode.Disposable {
  session?: vscode.DebugSession;
  stopped = false;
  frameId?: number;
  stopSeq = 0;
  private lastRefreshStopSeq = -1;
  private initialFrameId?: number;
  trace?: TraceStore;
  traceSource?: string;
  private traceSession?: vscode.DebugSession;
  private lastSourceFile?: string;
  private starting = false;
  private running = false;
  private activeChildren = new Set<ChildProcess>();
  lastRunAll?: RunAllPayload;
  private refreshVersion = 0;
  private pageVersions = new Map<string, number>();
  private completedPages = new Map<string, { refreshVersion: number; view: any; viewShape?: string }>();
  private revealOnStop = false;
  cursor = -1;
  traceView = false;
  watches: string[];
  offsets: Record<string, unknown> = {};
  shapes: Record<string, string> = {};
  live?: any;
  stdout = '';
  status = '准备就绪：点击「编译并调试」开始。';
  phase = 'idle';
  log: { type: string; text: string; steps?: number[] }[] = [];
  private subsCache = new Map<string, { version: number; subs: SubTable; pointers: Record<string, string[]> }>();
  readonly output = vscode.window.createOutputChannel('CP Visual Debugger');
  readonly diag = vscode.languages.createDiagnosticCollection('cpviz');
  readonly inputs: InputManager;
  readonly panel: PanelProvider;
  readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  readonly debugItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 51);
  readonly decoTraceLine = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('cpviz.traceLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('cpviz.traceLineBackground'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  readonly decoHits = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('cpviz.hitCountForeground'), margin: '0 0 0 2em' } });
  readonly decoInline = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('cpviz.inlineValueForeground'), margin: '0 0 0 2em', fontStyle: 'italic' } });

  constructor(private ctx: vscode.ExtensionContext) {
    this.inputs = new InputManager(ctx.workspaceState);
    this.watches = ctx.workspaceState.get<string[]>('cpviz.watches', []);
    this.panel = new PanelProvider(ctx.extensionUri, (msg, sink) => this.onPanelMessage(msg, sink));
    this.statusItem.command = 'cpviz.selectInput';
    this.debugItem.command = 'cpviz.debug';
    this.debugItem.text = '$(debug-alt) CP 调试';
    this.debugItem.tooltip = '保存、编译并启动调试';
  }

  dispose(): void {
    for (const child of this.activeChildren) killProcessTree(child);
    this.activeChildren.clear();
    this.panel.dispose();
  }

  // ------------------------------------------------------------ 日志与面板同步
  say(type: 'in' | 'out' | 'err' | 'sys', text: string, steps?: number[]) {
    const e = { type, text, steps };
    this.log.push(e);
    if (this.log.length > 300) this.log.shift();
    this.panel.post({ type: 'log', entry: e });
  }

  setStatus(text: string, phase?: string) {
    this.status = text;
    if (phase) this.phase = phase;
    this.postStatus();
  }

  private reportBuildFailure(output: string, diagnostics: Diag[]) {
    const hasErrors = diagnostics.some(d => d.severity === 'error');
    const hint = hasErrors ? '编译失败：请到「问题」定位错误，修正后重新启动。' : '编译失败：请查看「输出 → CP Visual Debugger」中的原因。';
    this.setStatus(hint, 'idle');
    const lines = output.trim().split(/\r?\n/).filter(Boolean);
    const errors = lines.filter(line => /error|undefined reference|multiple definition|无法启动编译器/i.test(line));
    const detail = (errors.length ? errors : lines).slice(0, 6).join('\n');
    this.say('err', hint + (detail ? '\n' + detail : ''));
    if (hasErrors) void vscode.commands.executeCommand('workbench.actions.view.problems');
    else this.output.show(true);
  }

  private postStatus(target?: PanelSink) {
    const sourceFile = this.traceView ? this.traceSource : this.session?.configuration.sourceFile ?? this.currentSourceFile();
    this.panel.post({
      type: 'status', text: this.status, phase: this.phase, hasSession: !!this.session,
      hasTrace: !!this.trace, input: this.currentInputLabel(), source: sourceFile ? path.basename(sourceFile) : '', sourceFile,
    }, target);
  }

  currentInputLabel(): string {
    if (this.session?.configuration.__cpvizInputLabel) return this.session.configuration.__cpvizInputLabel;
    const f = this.currentSourceFile();
    return f ? describe(this.inputs.current(f)) : '';
  }

  fullState(target?: PanelSink) {
    this.postStatus(target);
    this.panel.post({ type: 'logAll', entries: this.log }, target);
    this.panel.post({ type: 'stdout', text: this.stdout, append: false }, target);
    if (this.live) this.panel.post({ type: 'live', ...this.live }, target);
    if (this.trace) {
      const pointers = this.traceSource ? this.analysis(this.traceSource).pointers : {};
      this.panel.post({ type: 'trace', summary: this.trace.summary(), indent: this.indentTable(), pointers }, target);
      this.postWatches(target);
      if (this.cursor >= 0) {
        this.panel.post({
          type: 'traceState', state: this.trace.state(this.cursor), view: this.traceView,
          watchValues: this.watches.map(w => this.trace!.resolve(w, this.cursor) ?? '—'),
        }, target);
      }
    }
    if (this.lastRunAll) this.panel.post(this.lastRunAll, target);
  }

  // ------------------------------------------------------------ 源码分析缓存
  currentSourceFile(): string | undefined {
    const ed = vscode.window.activeTextEditor;
    if (ed && CPP_LANGS.has(ed.document.languageId) && ed.document.uri.scheme === 'file') {
      this.lastSourceFile = ed.document.uri.fsPath;
      return this.lastSourceFile;
    }
    return this.lastSourceFile ?? this.session?.configuration.sourceFile ?? this.traceSource;
  }

  private findOpenDoc(file: string): vscode.TextDocument | undefined {
    const key = normalizePathKey(file);
    return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && normalizePathKey(d.uri.fsPath) === key);
  }

  analysis(file: string) {
    const key = normalizePathKey(file);
    const doc = this.findOpenDoc(file);
    const version = doc?.version ?? -1;
    const hit = this.subsCache.get(key);
    if (hit && hit.version === version && version !== -1) return hit;
    const text = doc ? doc.getText() : fs.readFileSync(file, 'utf8');
    const subs = scanSubscripts(text);
    const r = { version, subs, pointers: pointerVars(subs) };
    this.subsCache.set(key, r);
    return r;
  }

  indentTable(): number[] {
    if (!this.traceSource) return [];
    try {
      const text = fs.readFileSync(this.traceSource, 'utf8').split(/\r?\n/);
      return text.map(l => { const m = /^[ \t]*/.exec(l)![0]; return Math.floor(m.replace(/\t/g, '    ').length / 4); });
    } catch { return []; }
  }

  // ------------------------------------------------------------ 启动调试
  async buildConfig(
    sourceFile: string,
    input: InputChoice,
    record: boolean,
    overrideFlags?: string[],
  ): Promise<vscode.DebugConfiguration | undefined> {
    const inputData = await this.inputs.read(sourceFile, input);
    if (!inputData) return undefined;
    const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
    const gdbPath = resolveGdb(cfg('gdb.path', ''), compilerPath);
    const chk = await checkGdb(gdbPath);
    if (!chk.ok) {
      const pick = await vscode.window.showErrorMessage(chk.message ?? '找不到 GDB', '打开设置', '查看安装说明');
      if (pick === '打开设置') vscode.commands.executeCommand('workbench.action.openSettings', 'cpviz.gdb.path');
      if (pick === '查看安装说明') this.openSetupGuide();
      return undefined;
    }
    if (!chk.python) {
      const pick = await vscode.window.showErrorMessage(chk.message!, '查看安装说明');
      if (pick) this.openSetupGuide();
      return undefined;
    }
    // 合并 launch.json 覆盖的编译参数后再补齐 -g 与栈大小，避免用户配置覆盖掉调试符号或大栈
    const flags = overrideFlags ? [...overrideFlags] : splitArgs(cfg('compiler.flags', '-std=c++17 -g -O0 -Wall -Wextra'));
    if (!flags.some(f => f === '-g' || f.startsWith('-g'))) flags.push('-g');
    const stackMB = cfg('compiler.stackSizeMB', 256);
    if (process.platform === 'win32' && stackMB > 0 && !flags.some(f => f.includes('--stack'))) flags.push(`-Wl,--stack=${stackMB * 1024 * 1024}`);
    const { stdinFile, stdinText } = inputData;
    const { subs } = this.analysis(sourceFile);
    return {
      type: 'cpviz', request: 'launch', name: `CP: ${path.basename(sourceFile)}`,
      sourceFile, compilerPath, compilerFlags: flags, boundsCheck: cfg('compiler.boundsCheck', false),
      usePch: cfg('build.usePch', true),
      buildRoot: cfg('build.dir', ''), gdbPath, pythonScript: path.join(this.ctx.extensionPath, 'gdb', 'cpviz.py'),
      printerDirs: printerDirs(compilerPath), stdinFile, stdinText, record,
      cwd: input.kind === 'none' ? path.dirname(sourceFile) : undefined,
      defaultCount: cfg('view.defaultCount', 10), sentinels: cfg('view.sentinels', ['LLONG_MAX', 'INT_MAX', '0x3f3f3f3f', '0x3f3f3f3f3f3f3f3f']),
      maxSteps: cfg('trace.maxSteps', 50000), maxSeconds: cfg('trace.maxSeconds', 10), subs,
      unbufferedStdout: cfg('io.unbufferedStdout', true), externalConsole: cfg('io.externalConsole', false),
      logMI: cfg('debug.logMI', false), stopAtEntry: cfg('debug.stopAtEntry', false), __cpvizResolved: true,
      __cpvizInputLabel: inputData.inputLabel ?? describe(input),
    };
  }

  async startDebug(record: boolean, forcePick = false) {
    if (this.starting) return;
    this.starting = true;
    try {
      const file = this.currentSourceFile();
      if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再点击「编译并调试」。'); return; }
      const doc = this.findOpenDoc(file);
      if (doc?.isDirty && !await doc.save()) return;
      const input = await this.inputs.resolve(file, forcePick);
      if (!input) return;
      this.updateStatusItem();
      const conf = await this.buildConfig(file, input, record);
      if (!conf) return;
      if (this.session) { try { await vscode.debug.stopDebugging(this.session); } catch { /* ignore */ } }
      this.diag.clear();
      this.stdout = '';
      this.panel.post({ type: 'stdout', text: '', append: false });
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
      await vscode.debug.startDebugging(folder, conf, { suppressDebugView: true });
    } finally { this.starting = false; }
  }

  // DebugConfigurationProvider：没有 launch.json 时按 F5，或 launch.json 里写了 type: cpviz
  provideDebugConfigurations(): vscode.DebugConfiguration[] {
    return [{ type: 'cpviz', request: 'launch', name: 'CP: 调试当前文件', sourceFile: '${file}' }];
  }

  async resolveDebugConfiguration(_folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration | undefined> {
    if (config.__cpvizResolved) return config;
    if (!config.type && !config.request) {
      const ed = vscode.window.activeTextEditor;
      if (!ed || !CPP_LANGS.has(ed.document.languageId)) return config;
      config = { type: 'cpviz', request: 'launch', name: 'CP: 调试当前文件', sourceFile: ed.document.uri.fsPath };
    }
    return config;
  }

  async resolveDebugConfigurationWithSubstitutedVariables(_folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration | undefined> {
    if (config.__cpvizResolved) return config;
    const file: string | undefined = config.sourceFile || vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再启动调试。'); return undefined; }
    const doc = this.findOpenDoc(file);
    if (doc?.isDirty && !await doc.save()) return undefined;
    let input: InputChoice | undefined;
    if (config.stdinFile) input = { kind: 'file', file: config.stdinFile };
    else input = await this.inputs.resolve(file);
    if (!input) return undefined;
    const overrideFlags = Array.isArray(config.compilerFlags) ? config.compilerFlags.map(String) : undefined;
    const full = await this.buildConfig(file, input, !!config.record, overrideFlags);
    if (!full) return undefined;
    // launch.json 里显式写的字段优先（compilerFlags 已在 buildConfig 中安全合并）
    for (const k of ['args', 'stopAtEntry', 'boundsCheck', 'maxSteps', 'maxSeconds', 'usePch']) {
      if (config[k] !== undefined) full[k] = config[k];
    }
    if (config.name) full.name = config.name;
    return full;
  }

  // ------------------------------------------------------------ 调试事件
  onSessionStart(s: vscode.DebugSession) {
    if (s.type !== 'cpviz') return;
    this.session = s;
    this.revealOnStop = true;
    this.lastSourceFile = s.configuration.sourceFile;
    this.trace = undefined;
    this.traceSource = undefined;
    this.traceSession = undefined;
    this.cursor = -1;
    this.traceView = false;
    this.frameId = undefined;
    this.stopSeq = 0;
    this.lastRefreshStopSeq = -1;
    this.initialFrameId = undefined;
    this.offsets = {};
    this.shapes = {};
    this.pageVersions.clear();
    this.completedPages.clear();
    this.stdout = '';
    this.refreshVersion++;
    void vscode.commands.executeCommand('setContext', 'cpviz.traceActive', false);
    this.panel.post({ type: 'reset' });
    this.updateDecorations();
    this.stopped = false;
    this.live = undefined;
    this.panel.post({ type: 'live', stopSeq: 0, frame: null, vars: [], pointers: {} });
    const file = s.configuration.sourceFile as string;
    this.setStatus(s.configuration.record ? `正在编译并录制 ${path.basename(file)} …` : `正在编译并启动 ${path.basename(file)} …`, s.configuration.record ? 'recording' : 'running');
  }

  onSessionEnd(s: vscode.DebugSession) {
    if (s !== this.session) return;
    this.session = undefined;
    this.stopped = false;
    this.refreshVersion++;
    this.setStatus(this.trace ? '调试已结束。轨迹仍可回看；要查看完整现场请重新录制或调试。' : '调试已结束。', 'idle');
  }

  onActiveStackItem(item: any) {
    if (!item || item.session !== this.session || typeof item.frameId !== 'number') return;
    // 同一次停下时，VS Code 会自动选中栈顶帧；避免紧接 cpviz/stopped 重复拉取整页 panel
    if (this.stopped && this.lastRefreshStopSeq === this.stopSeq) {
      if (this.initialFrameId === undefined) {
        this.initialFrameId = item.frameId;
        this.frameId = item.frameId;
        return;
      }
      if (this.frameId === item.frameId) return;
    }
    this.frameId = item.frameId;
    void this.refreshLive(item.frameId);
  }

  async onCustomEvent(e: vscode.DebugSessionCustomEvent) {
    if (e.session.type !== 'cpviz' || e.session !== this.session) return;
    const b = e.body ?? {};
    switch (e.event) {
      case 'cpviz/build': {
        this.output.appendLine(`> ${b.command}`);
        if (b.output) this.output.appendLine(b.output);
        this.applyDiagnostics(e.session.configuration.sourceFile, b.diagnostics ?? []);
        if (!b.ok) {
          this.reportBuildFailure(String(b.output ?? ''), b.diagnostics ?? []);
        } else {
          const pchNote = b.usedPch ? '（PCH 加速）' : '';
          this.say('sys', b.skipped ? '源文件没有变化，跳过编译' : `编译成功，用时 ${(b.ms / 1000).toFixed(1)} 秒${pchNote}`);
        }
        break;
      }
      case 'cpviz/stopped': {
        const reveal = this.revealOnStop;
        this.revealOnStop = false;
        this.stopSeq++;
        this.initialFrameId = undefined;
        this.stopped = true;
        this.frameId = undefined;
        this.traceView = false;
        this.setStatus(b.description ? `已停下：${b.description}` : '已停下', 'stopped');
        await this.refreshLive();
        this.updateDecorations();
        if (reveal && e.session === this.session && this.stopped) void vscode.commands.executeCommand('cpviz.panel.focus');
        break;
      }
      case 'cpviz/running':
        this.stopped = false;
        this.refreshVersion++;
        if (this.phase !== 'recording') this.setStatus('程序正在运行…', 'running');
        break;
      case 'cpviz/stdout':
        this.stdout = b.append === false ? b.text : this.stdout + b.text;
        if (this.stdout.length > MAX_UI_STDOUT) this.stdout = this.stdout.slice(-MAX_UI_STDOUT);
        this.panel.post({ type: 'stdout', text: b.text, append: b.append !== false });
        break;
      case 'cpviz/recording':
        this.setStatus('正在录制：程序结束或达到步数、时间上限后可回看。', 'recording');
        break;
      case 'cpviz/traceReady':
        await this.loadTrace(b.file, e.session.configuration.sourceFile, b);
        this.traceSession = e.session;
        break;
      case 'cpviz/replayed':
        if (b.done && this.trace) {
          this.cursor = b.step;
          this.panel.post({ type: 'cursor', step: b.step });
          if (b.diverged) {
            this.say(
              'err',
              `重放与录制轨迹存在偏差：期望停在 ${b.expectFunc ?? '?'} 第 ${b.expectLine ?? '?'} 行，实际停在 ${b.actualFunc ?? '?'} 第 ${b.actualLine ?? '?'} 行（程序可能依赖随机种子、时间、指针地址或外部文件）。`,
            );
          }
        }
        break;
      case 'cpviz/exited':
        this.stopped = false;
        this.setStatus(`程序已结束，返回值 ${b.code}${this.trace ? '。轨迹可以继续回看。' : ''}`, 'exited');
        break;
    }
  }

  applyDiagnostics(sourceFile: string, diags: Diag[]) {
    this.diag.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    let lastPrimary: vscode.Diagnostic | undefined;
    const RelInfo = (vscode as any).DiagnosticRelatedInformation;
    const Loc = (vscode as any).Location;
    for (const d of diags) {
      const file = path.isAbsolute(d.file) ? d.file : path.resolve(path.dirname(sourceFile), d.file);
      const line = Math.max(0, d.line - 1);
      const col = Math.max(0, d.col - 1);
      const range = new vscode.Range(line, col, line, col + 1);
      if (d.severity === 'note' && lastPrimary && RelInfo && Loc) {
        lastPrimary.relatedInformation = [
          ...(lastPrimary.relatedInformation ?? []),
          new RelInfo(new Loc(vscode.Uri.file(file), range), d.message),
        ];
        continue;
      }
      const sev = d.severity === 'error'
        ? vscode.DiagnosticSeverity.Error
        : d.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Information;
      const dg = new vscode.Diagnostic(range, d.message, sev);
      dg.source = 'g++';
      if (d.severity !== 'note') lastPrimary = dg;
      (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(dg);
    }
    for (const [f, list] of byFile) this.diag.set(vscode.Uri.file(f), list);
  }

  async refreshLive(frameId?: number) {
    const s = this.session;
    if (!s || !this.stopped) return;
    const version = ++this.refreshVersion;
    const stopSeq = this.stopSeq;
    this.lastRefreshStopSeq = stopSeq;
    try {
      const pageSize = cfg('view.defaultCount', 10);
      const body = await s.customRequest('cpviz/panel', { frameId, offsets: this.offsets, shapes: this.shapes, count: pageSize });
      if (s !== this.session || !this.stopped || version !== this.refreshVersion) return;
      // A page or shape update may finish while this full refresh is in flight. Keep that newer view.
      for (const v of body.vars) {
        const page = this.completedPages.get(`${v.scope}:${v.name}`);
        if (page?.refreshVersion === version) {
          v.view = page.view;
          if (page.viewShape) v.viewShape = page.viewShape;
        }
      }
      const file = s.configuration.sourceFile as string;
      const frameKey = makeFrameKey(body.frame, frameId);
      this.live = { stopSeq, frameKey, frame: body.frame, vars: body.vars, pointers: this.analysis(file).pointers, pageSize };
      if (!this.traceView) this.panel.post({ type: 'live', ...this.live });
    } catch (e: any) {
      this.output.appendLine('刷新面板失败：' + e.message);
    }
  }

  async loadTrace(file: string, sourceFile: string, info: any) {
    try {
      this.trace = TraceStore.load(file);
    } catch (e: any) {
      this.say('err', '读取轨迹失败：' + e.message);
      return;
    }
    this.traceSource = sourceFile;
    const T = this.trace.length;
    this.cursor = T ? 0 : -1;
    this.traceView = true;
    vscode.commands.executeCommand('setContext', 'cpviz.traceActive', T > 0);
    const m = this.trace.meta;
    const why = m.truncated ? `（达到${m.reason === 'maxSeconds' ? '时间' : '步数'}上限，只录到这里，可在设置 cpviz.trace.* 调大）` : '';
    this.say('sys', `录制完成：${T} 步，用时 ${m.seconds ?? '?'} 秒${why}。拖动时间线回看，或在下方输入 goto / changes / watch。`);
    if (info.errors) this.say('err', `录制时有 ${info.errors} 次取值失败：${info.lastError ?? ''}`);
    this.setStatus(`轨迹已就绪：${T} 步`, this.phase);
    const pointers = this.analysis(sourceFile).pointers;
    this.panel.post({ type: 'trace', summary: this.trace.summary(), indent: this.indentTable(), pointers });
    this.postWatches();
    this.setCursor(0);
    vscode.commands.executeCommand('cpviz.panel.focus');
  }

  postWatches(target?: PanelSink) {
    if (!this.trace) { this.panel.post({ type: 'watches', items: this.watches.map(expr => ({ expr, marks: [] })) }, target); return; }
    const items = this.watches.map(expr => ({ expr, marks: this.trace!.changesOf(expr, 3000) }));
    this.panel.post({ type: 'watches', items }, target);
  }

  setCursor(s: number) {
    if (!this.trace || !this.trace.length) return;
    this.cursor = Math.max(0, Math.min(this.trace.length - 1, s));
    this.traceView = true;
    const st = this.trace.state(this.cursor);
    this.panel.post({ type: 'traceState', state: st, view: true, watchValues: this.watches.map(w => this.trace!.resolve(w, this.cursor) ?? '—') });
    this.updateDecorations(true, st);
  }

  updateDecorations(reveal = false, precomputedState?: TraceState) {
    for (const ed of vscode.window.visibleTextEditors) {
      ed.setDecorations(this.decoTraceLine, []);
      ed.setDecorations(this.decoHits, []);
      ed.setDecorations(this.decoInline, []);
    }
    if (!this.trace || this.cursor < 0 || !this.traceSource) return;
    const srcKey = normalizePathKey(this.traceSource);
    const ed = vscode.window.visibleTextEditors.find(e => normalizePathKey(e.document.uri.fsPath) === srcKey);
    if (!ed) return;
    const st = precomputedState ?? this.trace.info(this.cursor);
    const lineIdx = st.line - 1;
    let hitsMap: Record<number, number> | undefined;
    if (cfg('trace.showHitCounts', true)) {
      hitsMap = this.trace.hitsUpTo(this.cursor);
      const opts: vscode.DecorationOptions[] = [];
      for (const [l, n] of Object.entries(hitsMap)) {
        const li = +l - 1;
        if (li < 0 || li >= ed.document.lineCount || (this.traceView && li === lineIdx)) continue;
        const end = ed.document.lineAt(li).range.end;
        opts.push({ range: new vscode.Range(end, end), renderOptions: { after: { contentText: `×${n}` } } });
      }
      ed.setDecorations(this.decoHits, opts);
    }
    if (!this.traceView) return;
    if (lineIdx >= 0 && lineIdx < ed.document.lineCount) {
      ed.setDecorations(this.decoTraceLine, [new vscode.Range(lineIdx, 0, lineIdx, 0)]);
      const state = precomputedState ?? this.trace.state(this.cursor);
      const text = ed.document.lineAt(lineIdx).text;
      const parts: string[] = [];
      for (const v of state.locals) if (new RegExp(`\\b${escapeRegExp(v.name)}\\b`).test(text)) parts.push(`${v.name} = ${v.value}`);
      const { subs } = this.analysis(this.traceSource);
      for (const [base, idxs] of subs[st.line] ?? []) {
        const expr = `${base}[${idxs.join('][')}]`;
        const v = this.trace.resolve(expr, this.cursor);
        if (v !== undefined) parts.push(`${expr} = ${v}`);
      }
      const lineHits = hitsMap ? (hitsMap[st.line] ?? 0) : this.trace.hitCountAt(st.line, this.cursor);
      const end = ed.document.lineAt(lineIdx).range.end;
      ed.setDecorations(this.decoInline, [{ range: new vscode.Range(end, end), renderOptions: { after: { contentText: `第 ${this.cursor} 步　${parts.join('　')}　×${lineHits}` } } }]);
      if (reveal) ed.revealRange(new vscode.Range(lineIdx, 0, lineIdx, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  async replayAtCursor() {
    if (!this.trace || this.cursor < 0) { vscode.window.showInformationMessage('还没有录制轨迹。'); return; }
    if (!this.session) {
      vscode.window.showInformationMessage('调试会话已结束：请先重新录制（录制后会话会保留，可随时重放）。');
      return;
    }
    if (this.traceSession !== this.session) {
      this.say('err', '这段轨迹不属于当前调试会话，请重新录制。');
      return;
    }
    const info = this.trace.info(this.cursor);
    const targetHitCount = this.trace.hitCountAt(info.line, this.cursor);
    this.say('sys', `以相同输入重新运行，静默执行到第 ${this.cursor} 步后停下…`);
    this.setStatus(`正在重放到第 ${this.cursor} 步…`, 'running');
    try {
      await this.session.customRequest('cpviz/replayTo', {
        step: this.cursor,
        targetLine: info.line,
        targetHitCount,
        expectLine: info.line,
        expectFunc: info.fn,
        expectDepth: info.depth,
      });
    } catch (e: any) { this.say('err', '重放失败：' + e.message); }
  }

  async record() {
    // 新录制使用当前源码和样例；已保存的修改、头文件变化也必须进入新构建。
    await this.startDebug(true);
  }

  // ------------------------------------------------------------ 查询栏
  async runQuery(raw: string) {
    const text = raw.trim();
    if (!text) return;
    this.say('in', text);
    let m: RegExpExecArray | null;
    const T = this.trace;
    try {
      if (text === 'help' || text === '帮助') {
        this.say('out', [
          '表达式：n  u  dist[3]  dist[u]  dist[1..n]  g[2]  pq  pq.top()  v.size()  a[i][j].first',
          '统计：count(dist[1..n] != INF)  max(a[1..n])  min(...)  sum(...)  find(a, 7)',
          '轨迹：goto u == 4   changes dist[4]   line 25   step 120   watch 表达式   unwatch 表达式',
          '其他：record（录制）  replay（重放到当前步）',
          '程序停下时查询的是实时值；拖动时间线后查询的是轨迹记录值。',
        ].join('\n'));
        return;
      }
      if (text === 'record') { await this.record(); return; }
      if (text === 'replay') { await this.replayAtCursor(); return; }
      if ((m = /^watch\s+(.+)$/.exec(text))) {
        const w = m[1].trim();
        if (!this.watches.includes(w)) this.watches.push(w);
        await this.ctx.workspaceState.update('cpviz.watches', this.watches);
        this.postWatches();
        if (this.trace && this.cursor >= 0) this.setCursor(this.cursor);
        this.say('sys', `已监视 ${w}${T ? '，每次变化标在时间线上' : '（录制轨迹后会在时间线上标出变化）'}`);
        return;
      }
      if ((m = /^unwatch\s+(.+)$/.exec(text))) { this.removeWatch(m[1].trim()); return; }
      if (/^(goto|changes|line|step)\b/.test(text) && !T) { this.say('err', '这个命令需要先录制轨迹：点面板上的「录制轨迹」，或输入 record。'); return; }
      if (T && (m = /^goto\s+(.+)$/.exec(text))) {
        const r = T.gotoCond(m[1], this.cursor);
        if ('error' in r) { this.say('err', r.error); return; }
        this.setCursor(r.step);
        const st = T.info(r.step);
        this.say('out', `第 ${r.step} 步，第 ${st.line} 行（${st.fn}）${r.wrapped ? '，已从头回绕' : ''}`, [r.step]);
        return;
      }
      if (T && (m = /^changes\s+(.+)$/.exec(text))) {
        const list = T.changesOf(m[1]);
        if (!list.length) { this.say('out', `${m[1]} 在轨迹中没有记录到变化（轨迹记录标量、容器大小和源码里出现过的下标位置）`); return; }
        const shown = list.slice(0, 40).map(([s, v]) => `#${s} 第${T.info(s).line}行 → ${v}`).join('　');
        this.say('out', `${m[1]} 共变化 ${list.length} 次：${shown}${list.length > 40 ? '　…' : ''}`, list.slice(0, 40).map(x => x[0]));
        return;
      }
      if (T && (m = /^line\s+(\d+)$/.exec(text))) {
        const s = T.nextLine(+m[1], this.cursor);
        if (s < 0) { this.say('err', `第 ${m[1]} 行在轨迹中从未执行`); return; }
        this.setCursor(s);
        this.say('out', `第 ${m[1]} 行的下一次执行在第 ${s} 步`, [s]);
        return;
      }
      if (T && (m = /^step\s+(\d+)$/.exec(text))) { this.setCursor(+m[1]); this.say('out', `第 ${this.cursor} 步`); return; }
      // 普通表达式
      const useTrace = !!T && this.traceView;
      if (!useTrace && this.session && this.stopped) {
        const r = await this.session.customRequest('cpviz/eval', { expr: text, frameId: this.frameId });
        this.say('out', r.inf ? `${r.text}（${r.inf}）` : String(r.text ?? r.value ?? ''));
        return;
      }
      if (T) {
        const v = T.resolve(text, this.cursor);
        if (v !== undefined) { this.say('out', `${v}　（轨迹第 ${this.cursor} 步的记录值）`); return; }
        this.say('err', `轨迹里没有记录 ${text} 在第 ${this.cursor} 步的值。点「重放到此步」得到完整现场后就能查询任意表达式。`);
        return;
      }
      this.say('err', this.session ? '程序正在运行，停下后才能查询。' : '还没有开始调试。');
    } catch (e: any) {
      this.say('err', e.message ?? String(e));
    }
  }

  removeWatch(w: string) {
    this.watches = this.watches.filter(x => x !== w);
    void this.ctx.workspaceState.update('cpviz.watches', this.watches);
    this.postWatches();
    if (this.trace && this.cursor >= 0) this.setCursor(this.cursor);
  }

  // ------------------------------------------------------------ 面板消息
  async onPanelMessage(msg: any, sink?: PanelSink) {
    switch (msg.type) {
      case 'ready': this.fullState(sink); break;
      case 'query': await this.runQuery(msg.text); break;
      case 'seek': this.setCursor(msg.step); break;
      case 'record': await this.record(); break;
      case 'replay': await this.replayAtCursor(); break;
      case 'debug': await vscode.commands.executeCommand('cpviz.debug'); break;
      case 'pickInput': await vscode.commands.executeCommand('cpviz.selectInput'); break;
      case 'removeWatch': this.removeWatch(msg.expr); break;
      case 'runAll': await this.runAll(); break;
      case 'debugCase': await this.debugCphCase(msg.caseId); break;
      case 'popout': this.panel.openTab(); break;
      case 'live': this.traceView = false; this.updateDecorations(); if (this.live) this.panel.post({ type: 'live', ...this.live }); break;
      case 'shape': {
        const key = String(msg.key ?? '');
        const shape = String(msg.shape ?? '');
        this.shapes[key] = shape;
        delete this.offsets[key];
        const s = this.session;
        if (!s || !this.stopped) return;
        let scope = typeof msg.scope === 'string' && msg.scope ? msg.scope : undefined;
        let name = typeof msg.name === 'string' && msg.name ? msg.name : undefined;
        if ((!scope || !name) && key.includes(':')) {
          const sep = key.indexOf(':');
          scope = scope || key.slice(0, sep);
          name = name || key.slice(sep + 1);
        }
        if (!scope || !name) return;
        const version = this.refreshVersion, frameId = this.frameId;
        const pageVersion = (this.pageVersions.get(key) ?? 0) + 1;
        this.pageVersions.set(key, pageVersion);
        const pageSize = cfg('view.defaultCount', 10);
        try {
          const view = await s.customRequest('cpviz/window', {
            frameId, scope, root: name, path: [], mode: shape, start: 0, row: 0, col: 0, count: pageSize,
          });
          if (s !== this.session || !this.stopped || version !== this.refreshVersion || frameId !== this.frameId || pageVersion !== this.pageVersions.get(key)) return;
          this.completedPages.set(key, { refreshVersion: version, view, viewShape: shape });
          if (this.live) {
            const v = this.live.vars.find((x: any) => `${x.scope}:${x.name}` === key);
            if (v) { v.view = view; v.viewShape = shape; }
          }
          if (!this.traceView) this.panel.post({ type: 'window', key, view, viewShape: shape, pageSize });
        } catch (e: any) { this.say('err', e.message); }
        break;
      }
      case 'page': {
        const s = this.session;
        if (!s || !this.stopped) return;
        const version = this.refreshVersion, frameId = this.frameId;
        const pageVersion = (this.pageVersions.get(msg.key) ?? 0) + 1;
        this.pageVersions.set(msg.key, pageVersion);
        this.offsets[msg.key] = msg.mode === 'grid' ? [msg.row, msg.col] : msg.start;
        const defaultCount = cfg('view.defaultCount', 10);
        const count = typeof msg.count === 'number' && Number.isFinite(msg.count)
          ? Math.max(1, Math.min(200, Math.floor(msg.count)))
          : defaultCount;
        try {
          const view = await s.customRequest('cpviz/window', {
            frameId, scope: msg.scope, root: msg.name, path: [], mode: msg.mode, start: msg.start, count, row: msg.row, col: msg.col,
          });
          if (s !== this.session || !this.stopped || version !== this.refreshVersion || frameId !== this.frameId || pageVersion !== this.pageVersions.get(msg.key)) return;
          this.completedPages.set(msg.key, { refreshVersion: version, view });
          if (!this.traceView) this.panel.post({ type: 'window', key: msg.key, view, pageSize: defaultCount });
          if (this.live) { const v = this.live.vars.find((x: any) => `${x.scope}:${x.name}` === msg.key); if (v) v.view = view; }
        } catch (e: any) { this.say('err', e.message); }
        break;
      }
      case 'overlayFetch': {
        const s = this.session;
        if (!s || !this.stopped) return;
        const stopSeq = this.stopSeq, frameId = this.frameId;
        const start = Math.max(0, Math.floor(Number(msg.start) || 0));
        const count = Math.max(1, Math.min(64, Math.floor(Number(msg.count) || 32)));
        try {
          const view = await s.customRequest('cpviz/window', {
            frameId, scope: msg.scope, root: msg.name, path: [], mode: 'list', start, count,
          });
          if (s !== this.session || !this.stopped || stopSeq !== this.stopSeq || frameId !== this.frameId) return;
          this.panel.post({
            type: 'overlayData',
            key: msg.key,
            stopSeq,
            start: typeof view?.start === 'number' ? view.start : start,
            items: Array.isArray(view?.items) ? view.items : [],
          });
        } catch (e: any) {
          this.output.appendLine('获取图叠加数据失败：' + (e?.message ?? String(e)));
        }
        break;
      }
      case 'openLine': {
        const file = this.traceView ? this.traceSource : this.session?.configuration.sourceFile;
        if (!file) return;
        const doc = await vscode.workspace.openTextDocument(file);
        const ed = await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
        const r = new vscode.Range(msg.line - 1, 0, msg.line - 1, 0);
        ed.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        break;
      }
    }
  }

  async debugCphCase(caseId: number | string) {
    const file = this.currentSourceFile();
    if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件。'); return; }
    const prob = findCph(file);
    if (prob && prob.tests.length) {
      const match = prob.tests.find(t => t.id === caseId)
        ?? prob.tests.find(t => t.id !== undefined && String(t.id) === String(caseId))
        ?? (typeof caseId === 'number' ? prob.tests[caseId] : undefined);
      if (match) {
        await this.inputs.remember(file, cphChoice(prob.file, match));
        this.updateStatusItem();
        await this.startDebug(false);
        return;
      }
    }
    if (typeof caseId === 'string' && fs.existsSync(caseId)) {
      await this.inputs.remember(file, { kind: 'file', file: caseId });
      this.updateStatusItem();
      await this.startDebug(false);
      return;
    }
    this.say('err', `找不到对应的样例（${String(caseId)}），请刷新 CPH 样例后重试。`);
  }

  // ------------------------------------------------------------ 其他命令
  updateStatusItem() {
    const ed = vscode.window.activeTextEditor;
    const file = this.currentSourceFile();
    const c = file ? this.inputs.current(file) : undefined;
    const inputEditor = !!ed && ed.document.uri.scheme === 'file' && c?.kind === 'file'
      && normalizePathKey(c.file) === normalizePathKey(ed.document.uri.fsPath);
    void vscode.commands.executeCommand('setContext', 'cpviz.inputEditor', inputEditor);
    if (!ed || ed.document.uri.scheme !== 'file' || (!CPP_LANGS.has(ed.document.languageId) && !inputEditor)) {
      this.statusItem.hide(); this.debugItem.hide(); return;
    }
    this.statusItem.text = `$(file) 输入: ${describe(c)}`;
    this.statusItem.tooltip = c?.kind === 'cph'
      ? `${describe(c)}：每次启动读取 CPH 最新内容；点击切换，CP-VIZ 会记住选择。`
      : c?.kind === 'file' ? `${c.file}\n每次启动保存并读取此文件；点击切换输入。`
      : c?.kind === 'clipboard' ? '每次启动读取当时的剪贴板；点击切换输入。'
      : c?.kind === 'none' ? '标准输入为空；点击选择 CPH 样例、文件或剪贴板。'
      : '首次优先使用 CPH 样例，再查找输入文件；点击手动选择。';
    this.statusItem.show();
    this.debugItem.tooltip = `保存、编译并${this.session ? '重新启动' : '启动'} ${file ? path.basename(file) : '当前文件'} 的调试${!this.session && !vscode.debug.activeDebugSession && cfg('f5Override', true) ? '（F5）' : ''}`;
    this.debugItem.show();
    this.panel.post({ type: 'input', input: this.currentInputLabel() });
  }

  async selectInput() {
    const file = this.currentSourceFile();
    if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再选择样例输入。'); return; }
    await this.inputs.pick(file);
    this.updateStatusItem();
  }

  private execBinary(
    exe: string,
    cwd: string,
    inFile: string,
    outFile: string,
    timeoutMs: number,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; killed: boolean; ms: number; stderr: string; error?: Error }> {
    return new Promise(resolve => {
      let inFd: number | undefined;
      let outFd: number | undefined;
      try {
        inFd = fs.openSync(inFile, 'r');
        outFd = fs.openSync(outFile, 'w');
      } catch (err: any) {
        if (inFd !== undefined) try { fs.closeSync(inFd); } catch { /* ignore */ }
        if (outFd !== undefined) try { fs.closeSync(outFd); } catch { /* ignore */ }
        resolve({ code: null, signal: null, killed: false, ms: 0, stderr: '', error: err });
        return;
      }

      const t0 = Date.now();
      let p: ChildProcess;
      try {
        p = spawn(exe, [], { cwd, stdio: [inFd, outFd, 'pipe'], windowsHide: true });
      } catch (err: any) {
        try { fs.closeSync(inFd); } catch { /* ignore */ }
        try { fs.closeSync(outFd); } catch { /* ignore */ }
        resolve({ code: null, signal: null, killed: false, ms: 0, stderr: '', error: err });
        return;
      }
      // 子进程已继承句柄，父进程立即关闭避免 Windows 文件锁
      try { fs.closeSync(inFd); } catch { /* ignore */ }
      try { fs.closeSync(outFd); } catch { /* ignore */ }

      this.activeChildren.add(p);
      let stderr = '';
      p.stderr?.on('data', d => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += d.toString('utf8').slice(0, MAX_STDERR_CHARS - stderr.length);
      });

      let killed = false;
      let settled = false;
      const timer = setTimeout(() => {
        killed = true;
        killProcessTree(p);
      }, timeoutMs);

      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeChildren.delete(p);
        resolve({ code, signal, killed, ms: Date.now() - t0, stderr, error });
      };

      p.on('error', err => finish(null, null, err));
      p.on('close', (code, signal) => finish(code, signal));
    });
  }

  private buildRunFlags(): string[] {
    const flags = splitArgs(cfg('run.flags', '-std=c++17 -O2 -Wall -Wextra'));
    const stackMB = cfg('compiler.stackSizeMB', 256);
    if (process.platform === 'win32' && stackMB > 0 && !flags.some(f => f.includes('--stack'))) {
      flags.push(`-Wl,--stack=${stackMB * 1024 * 1024}`);
    }
    return flags;
  }

  async runOnly() {
    if (this.running) { this.say('sys', '已有运行任务正在进行，请稍候…'); return; }
    this.running = true;
    try {
      const file = this.currentSourceFile();
      if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再运行程序。'); return; }
      const doc = this.findOpenDoc(file);
      if (doc?.isDirty && !await doc.save()) return;
      const input = await this.inputs.resolve(file);
      if (!input) return;
      const inputData = await this.inputs.read(file, input);
      if (!inputData) return;
      this.updateStatusItem();

      const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
      const flags = this.buildRunFlags();
      const buildRoot = defaultBuildRoot(cfg('build.dir', ''));
      const buildDir = buildDirFor(buildRoot, file);
      this.say('sys', `编译 ${path.basename(file)} …`);
      const b = await compile({
        sourceFile: file, compiler: compilerPath, flags, buildDir, buildRoot,
        outputName: 'run_' + exeNameFor(file),
        boundsCheck: cfg('compiler.boundsCheck', false),
        ioHeader: false,
        usePch: cfg('build.usePch', true),
      });
      this.output.appendLine('> ' + b.command);
      if (b.output) this.output.appendLine(b.output);
      this.applyDiagnostics(file, b.diagnostics);
      if (!b.ok) { this.reportBuildFailure(b.output, b.diagnostics); return; }

      const inFile = path.join(buildDir, 'input.txt');
      const outFile = path.join(buildDir, 'output.txt');
      if (inputData.stdinFile) fs.copyFileSync(inputData.stdinFile, inFile);
      else fs.writeFileSync(inFile, inputData.stdinText ?? '');
      fs.writeFileSync(outFile, '');

      const timeoutMs = Math.max(100, cfg('run.timeoutSeconds', 5) * 1000);
      const res = await this.execBinary(b.exe, path.dirname(file), inFile, outFile, timeoutMs);

      const bounded = readBoundedUtf8(outFile, MAX_DIFF_BYTES);
      const uiText = bounded.text.length > MAX_UI_STDOUT
        ? bounded.text.slice(-MAX_UI_STDOUT)
        : bounded.text;
      this.stdout = uiText;
      this.panel.post({ type: 'stdout', text: uiText, append: false });

      if (res.error) {
        this.say('err', `无法运行生成的可执行文件：${res.error.message}`);
      } else if (res.killed) {
        this.say('err', `运行超过 ${timeoutMs / 1000} 秒被终止：可能是死循环，或者算法太慢。点击「编译并调试」，再用调试工具栏的「暂停」查看停在哪一行。`);
      } else {
        const dec = decodeExitCode(res.code, res.signal);
        const reasonText = dec.reason ? `（${dec.reason}）` : '';
        const truncNotice = bounded.truncated ? `\n（输出共 ${(bounded.size / (1024 * 1024)).toFixed(1)} MiB，仅读取前 2 MiB 用于比对）` : '';
        this.say(
          dec.ok ? 'sys' : 'err',
          `运行结束，用时 ${res.ms} 毫秒，返回值 ${res.code}${reasonText}${res.stderr ? '\nstderr：' + res.stderr.slice(0, 500) : ''}${truncNotice}`,
        );
        if (dec.ok) {
          const diffMode = cfg<DiffMode>('run.diffMode', 'token');
          const floatEps = cfg<number>('run.floatEps', 1e-6);
          if (input.kind === 'file') {
            const base = input.file.replace(/\.(in|txt)$/i, '');
            const ans = ['.out', '.ans', '.expected'].map(e => base + e).find(f => fs.existsSync(f));
            if (ans) this.say(...compareOutput(bounded.text, fs.readFileSync(ans, 'utf8'), path.basename(ans), diffMode, floatEps));
          } else if (input.kind === 'cph') {
            const label = inputData.inputLabel ?? describe(input);
            if (inputData.expectedOutput?.trim()) {
              this.say(...compareOutput(bounded.text, inputData.expectedOutput, label, diffMode, floatEps));
            } else {
              this.say('sys', `未比对答案：${label} 未填写预期输出。请在 CPH 填写后重新运行。`);
            }
          }
        }
      }
      void vscode.commands.executeCommand('cpviz.panel.focus');
    } finally {
      this.running = false;
    }
  }

  async runAll() {
    if (this.running) { this.say('sys', '已有运行任务正在进行，请稍候…'); return; }
    this.running = true;
    try {
      const file = this.currentSourceFile();
      if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再批量运行样例。'); return; }
      const doc = this.findOpenDoc(file);
      if (doc?.isDirty && !await doc.save()) return;

      const sourceName = path.basename(file);
      const prob = findCph(file);
      interface CaseSpec { id: number | string; idx: number; stdinFile: string | null; stdinText?: string; expected?: string; }
      const cases: CaseSpec[] = [];
      if (prob && prob.tests.length) {
        prob.tests.forEach((t, idx) => {
          cases.push({ id: t.id ?? idx, idx, stdinFile: null, stdinText: t.input, expected: t.output });
        });
      } else {
        const files = findCandidates(file);
        files.forEach((f, idx) => {
          const base = f.replace(/\.(in|txt)$/i, '');
          const ans = ['.out', '.ans', '.expected'].map(e => base + e).find(p => fs.existsSync(p));
          cases.push({ id: f, idx, stdinFile: f, expected: ans ? fs.readFileSync(ans, 'utf8') : undefined });
        });
      }

      if (!cases.length) {
        const emptyPayload: RunAllPayload = {
          type: 'runAllResult', source: sourceName, running: false,
          error: '未找到 CPH 样例或 .in 输入文件。请先在 CPH 载入题目或在同目录放置 .in 文件。', cases: [],
        };
        this.lastRunAll = emptyPayload;
        this.panel.post(emptyPayload);
        this.say('err', emptyPayload.error!);
        void vscode.commands.executeCommand('cpviz.panel.focus');
        return;
      }

      const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
      const flags = this.buildRunFlags();
      const flagsStr = flags.join(' ');
      const buildRoot = defaultBuildRoot(cfg('build.dir', ''));
      const buildDir = buildDirFor(buildRoot, file);

      const results: RunAllCaseResult[] = cases.map(c => ({ id: c.id, idx: c.idx, verdict: 'RUN' }));
      const emit = (running: boolean, extra?: Partial<RunAllPayload>) => {
        const payload: RunAllPayload = {
          type: 'runAllResult', source: sourceName, running, flags: flagsStr,
          cases: results.map(r => ({ ...r })), ...extra,
        };
        this.lastRunAll = payload;
        this.panel.post(payload);
      };

      emit(true);
      void vscode.commands.executeCommand('cpviz.panel.focus');
      this.say('sys', `批量评测 ${sourceName}（共 ${cases.length} 组样例）…`);

      const b = await compile({
        sourceFile: file, compiler: compilerPath, flags, buildDir, buildRoot,
        outputName: 'run_' + exeNameFor(file),
        boundsCheck: cfg('compiler.boundsCheck', false),
        ioHeader: false,
        usePch: cfg('build.usePch', true),
      });
      this.output.appendLine('> ' + b.command);
      if (b.output) this.output.appendLine(b.output);
      this.applyDiagnostics(file, b.diagnostics);
      if (!b.ok) {
        this.reportBuildFailure(b.output, b.diagnostics);
        emit(false, { compileMs: b.ms, error: '编译失败：请到「问题」面板或编译输出查看详情。', cases: [] });
        return;
      }

      const timeoutMs = Math.max(100, cfg('run.timeoutSeconds', 5) * 1000);
      const diffMode = cfg<DiffMode>('run.diffMode', 'token');
      const floatEps = cfg<number>('run.floatEps', 1e-6);
      const cwd = path.dirname(file);
      const concurrency = Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2)));
      let nextIdx = 0;

      const worker = async () => {
        while (nextIdx < cases.length) {
          const i = nextIdx++;
          const cs = cases[i];
          const inFile = path.join(buildDir, `runall_${i}.in`);
          const outFile = path.join(buildDir, `runall_${i}.out`);
          try {
            if (cs.stdinFile) fs.copyFileSync(cs.stdinFile, inFile);
            else fs.writeFileSync(inFile, cs.stdinText ?? '');
            fs.writeFileSync(outFile, '');

            const res = await this.execBinary(b.exe, cwd, inFile, outFile, timeoutMs);
            const bounded = readBoundedUtf8(outFile, MAX_DIFF_BYTES);
            const stdoutPreview = truncateText(bounded.text);
            const expectedPreview = cs.expected !== undefined ? truncateText(cs.expected) : undefined;

            if (res.error) {
              results[i] = {
                id: cs.id, idx: cs.idx, verdict: 'RE', ms: res.ms,
                signal: res.error.message, stdoutPreview, expectedPreview,
              };
            } else if (res.killed) {
              results[i] = {
                id: cs.id, idx: cs.idx, verdict: 'TLE', ms: res.ms,
                stdoutPreview, expectedPreview,
              };
            } else {
              const dec = decodeExitCode(res.code, res.signal);
              if (!dec.ok) {
                results[i] = {
                  id: cs.id, idx: cs.idx, verdict: 'RE', ms: res.ms,
                  exitCode: res.code ?? undefined, signal: res.signal ?? dec.reason,
                  stdoutPreview, expectedPreview,
                };
              } else if (cs.expected !== undefined && cs.expected.trim().length > 0) {
                const diff = diffOutput(bounded.text, cs.expected, diffMode, floatEps);
                results[i] = diff.ok
                  ? { id: cs.id, idx: cs.idx, verdict: 'AC', ms: res.ms, exitCode: 0, stdoutPreview, expectedPreview }
                  : {
                      id: cs.id, idx: cs.idx, verdict: 'WA', ms: res.ms, exitCode: 0,
                      stdoutPreview, expectedPreview,
                      diffLine: diff.diffLine, diffActual: diff.diffActual, diffExpected: diff.diffExpected,
                    };
              } else {
                results[i] = { id: cs.id, idx: cs.idx, verdict: 'SKIP', ms: res.ms, exitCode: 0, stdoutPreview };
              }
            }
            emit(true, { compileMs: b.ms });
          } finally {
            try { fs.unlinkSync(inFile); } catch { /* ignore */ }
            try { fs.unlinkSync(outFile); } catch { /* ignore */ }
          }
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, cases.length) }, () => worker());
      await Promise.all(workers);

      emit(false, { compileMs: b.ms });
      const countOf = (v: RunAllCaseResult['verdict']) => results.filter(r => r.verdict === v).length;
      const ac = countOf('AC'), wa = countOf('WA'), tle = countOf('TLE'), re = countOf('RE'), skip = countOf('SKIP');
      const compileInfo = b.skipped ? '编译缓存命中' : `编译 ${(b.ms / 1000).toFixed(2)}s`;
      const summary = [
        `AC ${ac}/${results.length}`,
        wa ? `WA ${wa}` : '',
        tle ? `TLE ${tle}` : '',
        re ? `RE ${re}` : '',
        skip ? `未比对 ${skip}` : '',
      ].filter(Boolean).join('，');
      this.say(wa || tle || re ? 'err' : 'sys', `批量评测 ${sourceName} 完成（${compileInfo}）：${summary}`);
    } finally {
      this.running = false;
    }
  }

  async checkToolchain() {
    const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
    const gdbPath = resolveGdb(cfg('gdb.path', ''), compilerPath);
    const chk = await checkGdb(gdbPath, true);
    const pd = printerDirs(compilerPath);
    const compilerFound = fs.existsSync(compilerPath);
    const lines = [
      `g++：${compilerPath}${compilerFound ? '' : '（没找到，请检查 PATH 或设置 cpviz.compiler.path）'}`,
      `GDB：${gdbPath}  ${chk.ok ? `版本 ${chk.version ?? '?'}，Python ${chk.python ? '可用' : '不可用'}` : '无法运行'}`,
      `libstdc++ 打印器：${pd.length ? pd.join('；') : '没找到（STL 容器会显示得比较原始）'}`,
      `构建目录：${defaultBuildRoot(cfg('build.dir', ''))}`,
    ];
    this.output.appendLine('—— 工具链检查 ——');
    for (const l of lines) this.output.appendLine(l);
    this.output.show(true);
    const ok = compilerFound && chk.ok && chk.python;
    const problem = !compilerFound ? '未找到 g++。请在设置 cpviz.compiler.path 中填写编译器的完整路径。' : chk.message ?? 'GDB 不可用，请检查 cpviz.gdb.path。';
    const pick = await (ok ? vscode.window.showInformationMessage('已找到 g++，GDB 的 Python 支持可用。可运行一个小样例确认编译。', '查看详情') : vscode.window.showWarningMessage(problem, '查看详情', '打开设置', '查看安装说明'));
    if (pick === '打开设置') void vscode.commands.executeCommand('workbench.action.openSettings', !compilerFound ? 'cpviz.compiler.path' : 'cpviz.gdb.path');
    if (pick === '查看安装说明') this.openSetupGuide();
  }

  openSetupGuide() {
    const uri = vscode.Uri.joinPath(this.ctx.extensionUri, 'docs', 'setup.md');
    vscode.commands.executeCommand('markdown.showPreview', uri);
  }
}

let activeController: Controller | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const c = new Controller(ctx);
  activeController = c;
  ctx.subscriptions.push(
    c, c.output, c.diag, c.statusItem, c.debugItem, c.decoTraceLine, c.decoHits, c.decoInline, c.panel,
    vscode.window.registerWebviewViewProvider('cpviz.panel', c.panel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.debug.registerDebugConfigurationProvider('cpviz', c),
    vscode.debug.registerDebugAdapterDescriptorFactory('cpviz', {
      createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(new CpvizDebugSession() as unknown as vscode.DebugAdapter),
    }),
    vscode.debug.onDidStartDebugSession(s => c.onSessionStart(s)),
    vscode.debug.onDidTerminateDebugSession(s => c.onSessionEnd(s)),
    vscode.debug.onDidReceiveDebugSessionCustomEvent(e => c.onCustomEvent(e)),
    vscode.window.onDidChangeActiveTextEditor(() => c.updateStatusItem()),
    vscode.window.onDidChangeVisibleTextEditors(() => c.updateDecorations()),
    vscode.commands.registerCommand('cpviz.debug', () => c.startDebug(false)),
    vscode.commands.registerCommand('cpviz.debugPickInput', () => c.startDebug(false, true)),
    vscode.commands.registerCommand('cpviz.record', () => c.record()),
    vscode.commands.registerCommand('cpviz.replayHere', () => c.replayAtCursor()),
    vscode.commands.registerCommand('cpviz.run', () => c.runOnly()),
    vscode.commands.registerCommand('cpviz.runAll', () => c.runAll()),
    vscode.commands.registerCommand('cpviz.openPanelTab', () => c.panel.openTab()),
    vscode.commands.registerCommand('cpviz.selectInput', () => c.selectInput()),
    vscode.commands.registerCommand('cpviz.checkToolchain', () => c.checkToolchain()),
    vscode.commands.registerCommand('cpviz.openPanel', () => vscode.commands.executeCommand('cpviz.panel.focus')),
    vscode.commands.registerCommand('cpviz.traceForward', () => c.setCursor(c.cursor + 1)),
    vscode.commands.registerCommand('cpviz.traceBack', () => c.setCursor(c.cursor - 1)),
    vscode.commands.registerCommand('cpviz.query', async () => {
      const q = await vscode.window.showInputBox({ prompt: 'CP-VIZ 查询（help 查看写法）', placeHolder: 'dist[1..n]、count(a != 0)、goto u == 4 …' });
      if (q) { await c.runQuery(q); vscode.commands.executeCommand('cpviz.panel.focus'); }
    }),
  );
  const onStack = (vscode.debug as any).onDidChangeActiveStackItem as vscode.Event<any> | undefined;
  if (onStack) ctx.subscriptions.push(onStack(item => c.onActiveStackItem(item)));
  c.updateStatusItem();
}

export function deactivate() {
  activeController?.dispose();
  activeController = undefined;
}

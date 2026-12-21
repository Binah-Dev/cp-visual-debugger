import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CpvizDebugSession } from './adapter';
import { buildDirFor, compile, defaultBuildRoot, Diag } from './build';
import { describe, InputChoice, InputManager } from './inputs';
import { PanelProvider } from './panel';
import { pointerVars, scanSubscripts, SubTable } from './subscripts';
import { checkGdb, printerDirs, resolveCompiler, resolveGdb } from './toolchain';
import { TraceStore } from './trace';

const CPP_LANGS = new Set(['cpp', 'c']);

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

class Controller implements vscode.DebugConfigurationProvider {
  session?: vscode.DebugSession;
  stopped = false;
  frameId?: number;
  trace?: TraceStore;
  traceSource?: string;
  private traceSession?: vscode.DebugSession;
  private lastSourceFile?: string;
  private starting = false;
  private refreshVersion = 0;
  private pageVersions = new Map<string, number>();
  private completedPages = new Map<string, { refreshVersion: number; view: any }>();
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
    this.panel = new PanelProvider(ctx.extensionUri, msg => this.onPanelMessage(msg));
    this.statusItem.command = 'cpviz.selectInput';
    this.debugItem.command = 'cpviz.debug';
    this.debugItem.text = '$(debug-alt) CP 调试';
    this.debugItem.tooltip = '保存、编译并启动调试';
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
    const errors = lines.filter(line => /error|无法启动编译器/i.test(line));
    const detail = (errors.length ? errors : lines).slice(0, 6).join('\n');
    this.say('err', hint + (detail ? '\n' + detail : ''));
    if (hasErrors) void vscode.commands.executeCommand('workbench.actions.view.problems');
    else this.output.show(true);
  }

  private postStatus() {
    const sourceFile = this.traceView ? this.traceSource : this.session?.configuration.sourceFile ?? this.currentSourceFile();
    this.panel.post({ type: 'status', text: this.status, phase: this.phase, hasSession: !!this.session,
      hasTrace: !!this.trace, input: this.currentInputLabel(), source: sourceFile ? path.basename(sourceFile) : '', sourceFile });
  }

  currentInputLabel(): string {
    if (this.session?.configuration.__cpvizInputLabel) return this.session.configuration.__cpvizInputLabel;
    const f = this.currentSourceFile();
    return f ? describe(this.inputs.current(f)) : '';
  }

  fullState() {
    this.postStatus();
    this.panel.post({ type: 'logAll', entries: this.log });
    this.panel.post({ type: 'stdout', text: this.stdout, append: false });
    if (this.live) this.panel.post({ type: 'live', ...this.live });
    if (this.trace) {
      this.panel.post({ type: 'trace', summary: this.trace.summary(), indent: this.indentTable() });
      this.postWatches();
      if (this.cursor >= 0) this.panel.post({ type: 'traceState', state: this.trace.state(this.cursor), view: this.traceView,
        watchValues: this.watches.map(w => this.trace!.resolve(w, this.cursor) ?? '—') });
    }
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

  analysis(file: string) {
    const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === file);
    const version = doc?.version ?? -1;
    const hit = this.subsCache.get(file);
    if (hit && hit.version === version && version !== -1) return hit;
    const text = doc ? doc.getText() : fs.readFileSync(file, 'utf8');
    const subs = scanSubscripts(text);
    const r = { version, subs, pointers: pointerVars(subs) };
    this.subsCache.set(file, r);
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
  async buildConfig(sourceFile: string, input: InputChoice, record: boolean): Promise<vscode.DebugConfiguration | undefined> {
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
    const flags = splitArgs(cfg('compiler.flags', '-std=c++17 -g -O0 -Wall -Wextra'));
    if (!flags.some(f => f === '-g' || f.startsWith('-g'))) flags.push('-g');
    const stackMB = cfg('compiler.stackSizeMB', 256);
    if (process.platform === 'win32' && stackMB > 0 && !flags.some(f => f.includes('--stack'))) flags.push(`-Wl,--stack=${stackMB * 1024 * 1024}`);
    const { stdinFile, stdinText } = inputData;
    const { subs } = this.analysis(sourceFile);
    return {
      type: 'cpviz', request: 'launch', name: `CP: ${path.basename(sourceFile)}`,
      sourceFile, compilerPath, compilerFlags: flags, boundsCheck: cfg('compiler.boundsCheck', false),
      buildRoot: cfg('build.dir', ''), gdbPath, pythonScript: path.join(this.ctx.extensionPath, 'gdb', 'cpviz.py'),
      printerDirs: printerDirs(compilerPath), stdinFile, stdinText, record,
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
      const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === file);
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
    const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === file);
    if (doc?.isDirty && !await doc.save()) return undefined;
    let input: InputChoice | undefined;
    if (config.stdinFile) input = { kind: 'file', file: config.stdinFile };
    else input = await this.inputs.resolve(file);
    if (!input) return undefined;
    const full = await this.buildConfig(file, input, !!config.record);
    if (!full) return undefined;
    // launch.json 里显式写的字段优先
    for (const k of ['compilerFlags', 'args', 'stopAtEntry', 'boundsCheck', 'maxSteps', 'maxSeconds']) if (config[k] !== undefined) full[k] = config[k];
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
    this.panel.post({ type: 'live', frame: null, vars: [], pointers: {} });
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
        } else this.say('sys', b.skipped ? '源文件没有变化，跳过编译' : `编译成功，用时 ${(b.ms / 1000).toFixed(1)} 秒`);
        break;
      }
      case 'cpviz/stopped': {
        const reveal = this.revealOnStop;
        this.revealOnStop = false;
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
        if (this.stdout.length > 200000) this.stdout = this.stdout.slice(-200000);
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
        if (b.done && this.trace) { this.cursor = b.step; this.panel.post({ type: 'cursor', step: b.step }); }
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
    for (const d of diags) {
      const file = path.isAbsolute(d.file) ? d.file : path.resolve(path.dirname(sourceFile), d.file);
      const sev = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
      const dg = new vscode.Diagnostic(new vscode.Range(d.line - 1, Math.max(0, d.col - 1), d.line - 1, Math.max(0, d.col - 1) + 1), d.message, sev);
      dg.source = 'g++';
      (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(dg);
    }
    for (const [f, list] of byFile) this.diag.set(vscode.Uri.file(f), list);
  }

  async refreshLive(frameId?: number) {
    const s = this.session;
    if (!s || !this.stopped) return;
    const version = ++this.refreshVersion;
    try {
      const body = await s.customRequest('cpviz/panel', { frameId, offsets: this.offsets, shapes: this.shapes, count: cfg('view.defaultCount', 10) });
      if (s !== this.session || !this.stopped || version !== this.refreshVersion) return;
      // A page may finish while this full refresh is in flight. Keep that newer view.
      for (const v of body.vars) {
        const page = this.completedPages.get(`${v.scope}:${v.name}`);
        if (page?.refreshVersion === version) v.view = page.view;
      }
      const file = s.configuration.sourceFile as string;
      this.live = { frame: body.frame, vars: body.vars, pointers: this.analysis(file).pointers, pageSize: cfg('view.defaultCount', 10) };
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
    this.panel.post({ type: 'trace', summary: this.trace.summary(), indent: this.indentTable() });
    this.postWatches();
    this.setCursor(0);
    vscode.commands.executeCommand('cpviz.panel.focus');
  }

  postWatches() {
    if (!this.trace) { this.panel.post({ type: 'watches', items: this.watches.map(expr => ({ expr, marks: [] })) }); return; }
    const items = this.watches.map(expr => ({ expr, marks: this.trace!.changesOf(expr, 3000) }));
    this.panel.post({ type: 'watches', items });
  }

  setCursor(s: number) {
    if (!this.trace || !this.trace.length) return;
    this.cursor = Math.max(0, Math.min(this.trace.length - 1, s));
    this.traceView = true;
    const st = this.trace.state(this.cursor);
    this.panel.post({ type: 'traceState', state: st, view: true, watchValues: this.watches.map(w => this.trace!.resolve(w, this.cursor) ?? '—') });
    this.updateDecorations(true);
  }

  updateDecorations(reveal = false) {
    for (const ed of vscode.window.visibleTextEditors) {
      ed.setDecorations(this.decoTraceLine, []);
      ed.setDecorations(this.decoHits, []);
      ed.setDecorations(this.decoInline, []);
    }
    if (!this.trace || this.cursor < 0 || !this.traceSource) return;
    const ed = vscode.window.visibleTextEditors.find(e => e.document.uri.fsPath === this.traceSource);
    if (!ed) return;
    const st = this.trace.info(this.cursor);
    const lineIdx = st.line - 1;
    if (cfg('trace.showHitCounts', true)) {
      const hits = this.trace.hitsUpTo(this.cursor);
      const opts: vscode.DecorationOptions[] = [];
      for (const [l, n] of Object.entries(hits)) {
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
      const state = this.trace.state(this.cursor);
      const text = ed.document.lineAt(lineIdx).text;
      const parts: string[] = [];
      for (const v of state.locals) if (new RegExp(`\\b${v.name}\\b`).test(text)) parts.push(`${v.name} = ${v.value}`);
      const { subs } = this.analysis(this.traceSource);
      for (const [base, idxs] of subs[st.line] ?? []) {
        const expr = `${base}[${idxs.join('][')}]`;
        const v = this.trace.resolve(expr, this.cursor);
        if (v !== undefined) parts.push(`${expr} = ${v}`);
      }
      const hits = this.trace.hitsUpTo(this.cursor)[st.line] ?? 0;
      const end = ed.document.lineAt(lineIdx).range.end;
      ed.setDecorations(this.decoInline, [{ range: new vscode.Range(end, end), renderOptions: { after: { contentText: `第 ${this.cursor} 步　${parts.join('　')}　×${hits}` } } }]);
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
    this.say('sys', `以相同输入重新运行，静默执行到第 ${this.cursor} 步后停下…`);
    this.setStatus(`正在重放到第 ${this.cursor} 步…`, 'running');
    try { await this.session.customRequest('cpviz/replayTo', { step: this.cursor }); }
    catch (e: any) { this.say('err', '重放失败：' + e.message); }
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
  async onPanelMessage(msg: any) {
    switch (msg.type) {
      case 'ready': this.fullState(); break;
      case 'query': await this.runQuery(msg.text); break;
      case 'seek': this.setCursor(msg.step); break;
      case 'record': await this.record(); break;
      case 'replay': await this.replayAtCursor(); break;
      case 'debug': await vscode.commands.executeCommand('cpviz.debug'); break;
      case 'pickInput': await vscode.commands.executeCommand('cpviz.selectInput'); break;
      case 'removeWatch': this.removeWatch(msg.expr); break;
      case 'live': this.traceView = false; this.updateDecorations(); if (this.live) this.panel.post({ type: 'live', ...this.live }); break;
      case 'shape': this.shapes[msg.key] = msg.shape; await this.refreshLive(this.frameId); break;
      case 'page': {
        const s = this.session;
        if (!s || !this.stopped) return;
        const version = this.refreshVersion, frameId = this.frameId;
        const pageVersion = (this.pageVersions.get(msg.key) ?? 0) + 1;
        this.pageVersions.set(msg.key, pageVersion);
        this.offsets[msg.key] = msg.mode === 'grid' ? [msg.row, msg.col] : msg.start;
        try {
          const view = await s.customRequest('cpviz/window', { frameId, scope: msg.scope, root: msg.name, path: [], mode: msg.mode, start: msg.start, count: cfg('view.defaultCount', 10), row: msg.row, col: msg.col });
          if (s !== this.session || !this.stopped || version !== this.refreshVersion || frameId !== this.frameId || pageVersion !== this.pageVersions.get(msg.key)) return;
          this.completedPages.set(msg.key, { refreshVersion: version, view });
          if (!this.traceView) this.panel.post({ type: 'window', key: msg.key, view, pageSize: cfg('view.defaultCount', 10) });
          if (this.live) { const v = this.live.vars.find((x: any) => `${x.scope}:${x.name}` === msg.key); if (v) v.view = view; }
        } catch (e: any) { this.say('err', e.message); }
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

  // ------------------------------------------------------------ 其他命令
  updateStatusItem() {
    const ed = vscode.window.activeTextEditor;
    const file = this.currentSourceFile();
    const c = file ? this.inputs.current(file) : undefined;
    const inputEditor = !!ed && ed.document.uri.scheme === 'file' && c?.kind === 'file' && c.file === ed.document.uri.fsPath;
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

  async runOnly() {
    const file = this.currentSourceFile();
    if (!file) { vscode.window.showWarningMessage('请先打开并保存一个 C/C++ 源文件，再运行程序。'); return; }
    const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === file);
    if (doc?.isDirty && !await doc.save()) return;
    const input = await this.inputs.resolve(file);
    if (!input) return;
    const inputData = await this.inputs.read(file, input);
    if (!inputData) return;
    this.updateStatusItem();
    const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
    const flags = splitArgs(cfg('compiler.flags', '-std=c++17 -g -O0 -Wall -Wextra'));
    const stackMB = cfg('compiler.stackSizeMB', 256);
    if (process.platform === 'win32' && stackMB > 0 && !flags.some(f => f.includes('--stack'))) flags.push(`-Wl,--stack=${stackMB * 1024 * 1024}`);
    const buildDir = buildDirFor(defaultBuildRoot(cfg('build.dir', '')), file);
    this.say('sys', `编译 ${path.basename(file)} …`);
    const b = await compile({ sourceFile: file, compiler: compilerPath, flags, buildDir, boundsCheck: cfg('compiler.boundsCheck', false) });
    this.output.appendLine('> ' + b.command);
    if (b.output) this.output.appendLine(b.output);
    this.applyDiagnostics(file, b.diagnostics);
    if (!b.ok) { this.reportBuildFailure(b.output, b.diagnostics); return; }
    const inFile = path.join(buildDir, 'input.txt'), outFile = path.join(buildDir, 'output.txt');
    if (inputData.stdinFile) fs.copyFileSync(inputData.stdinFile, inFile);
    else fs.writeFileSync(inFile, inputData.stdinText ?? '');
    fs.writeFileSync(outFile, '');
    const timeout = cfg('run.timeoutSeconds', 5) * 1000;
    const t0 = Date.now();
    const p = spawn(b.exe, [], { cwd: buildDir, env: { ...process.env, CPVIZ_STDIN: inFile, CPVIZ_STDOUT: outFile }, windowsHide: true });
    let stderr = '';
    p.stderr.on('data', d => (stderr += d.toString()));
    let killed = false;
    const timer = setTimeout(() => { killed = true; p.kill(); }, timeout);
    p.on('close', code => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      this.stdout = out;
      this.panel.post({ type: 'stdout', text: out, append: false });
      if (killed) this.say('err', `运行超过 ${timeout / 1000} 秒被终止：可能是死循环，或者算法太慢。点击「编译并调试」，再用调试工具栏的「暂停」查看停在哪一行。`);
      else this.say(code === 0 ? 'sys' : 'err', `运行结束，用时 ${ms} 毫秒，返回值 ${code}${stderr ? '\nstderr：' + stderr.slice(0, 500) : ''}`);
      // 有同名 .out / .ans 就比对
      if (input.kind === 'file' && !killed) {
        const base = input.file.replace(/\.(in|txt)$/i, '');
        const ans = ['.out', '.ans', '.expected'].map(e => base + e).find(f => fs.existsSync(f));
        if (ans) this.say(...compareOutput(out, fs.readFileSync(ans, 'utf8'), path.basename(ans)));
      }
      if (input.kind === 'cph' && !killed) {
        const label = inputData.inputLabel ?? describe(input);
        if (inputData.expectedOutput?.trim()) this.say(...compareOutput(out, inputData.expectedOutput, label));
        else this.say('sys', `未比对答案：${label} 未填写预期输出。请在 CPH 填写后重新运行。`);
      }
      vscode.commands.executeCommand('cpviz.panel.focus');
    });
  }

  async checkToolchain() {
    const compilerPath = resolveCompiler(cfg('compiler.path', 'g++'));
    const gdbPath = resolveGdb(cfg('gdb.path', ''), compilerPath);
    const chk = await checkGdb(gdbPath);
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

function compareOutput(actual: string, expected: string, name: string): ['sys' | 'err', string] {
  const norm = (s: string) => s.replace(/\r/g, '').split('\n').map(l => l.trimEnd()).join('\n').trimEnd();
  const a = norm(actual), e = norm(expected);
  if (a === e) return ['sys', `与 ${name} 比对：答案正确`];
  const al = a.split('\n'), el = e.split('\n');
  for (let i = 0; i < Math.max(al.length, el.length); i++) {
    if (al[i] !== el[i]) return ['err', `与 ${name} 比对：答案错误。第 ${i + 1} 行\n  期望：${el[i] ?? '（没有这一行）'}\n  实际：${al[i] ?? '（没有这一行）'}`];
  }
  return ['err', `与 ${name} 比对：答案错误`];
}

export function activate(ctx: vscode.ExtensionContext) {
  const c = new Controller(ctx);
  ctx.subscriptions.push(
    c.output, c.diag, c.statusItem, c.debugItem, c.decoTraceLine, c.decoHits, c.decoInline,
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
  if (onStack) ctx.subscriptions.push(onStack(item => {
    if (item && item.session === c.session && typeof item.frameId === 'number') { c.frameId = item.frameId; void c.refreshLive(item.frameId); }
  }));
  c.updateStatusItem();
}

export function deactivate() { /* 资源都挂在 subscriptions 上 */ }

const Module = require('module');
const fs = require('fs');
const path = require('path');
const ROOT = process.env.CPVIZ_TEST_EXTENSION || path.resolve(__dirname, '../..');
exports.create = (sourceFile, extraSettings = {}) => {
  const listeners = {}, commands = {}, posted = [], started = [], requests = [];
  let controller, factory, provider;
  const disposable = () => ({ dispose() {} });
  const ev = n => fn => { (listeners[n] ??= []).push(fn); return disposable(); };
  const doc = { uri: { fsPath: sourceFile, scheme: 'file' }, languageId: 'cpp', isDirty: false, version: 1,
    getText: () => fs.readFileSync(doc.uri.fsPath, 'utf8'), save: async () => true,
    get lineCount() { return doc.getText().split('\n').length; },
    lineAt: i => ({ text: doc.getText().split('\n')[i] ?? '', range: { end: { line: i, character: 80 } } }) };
  const editor = { document: doc, setDecorations() {}, revealRange() {} };
  const settings = { 'compiler.path': 'g++', ...extraSettings };
  const vscode = {
    window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }), createTextEditorDecorationType: disposable,
      registerWebviewViewProvider: (id, p) => { provider = p; return disposable(); },
      onDidChangeActiveTextEditor: ev('activeEditor'), onDidChangeVisibleTextEditors: ev('visible'),
      activeTextEditor: editor, visibleTextEditors: [editor],
      showInformationMessage: async () => undefined, showWarningMessage: async () => undefined, showErrorMessage: async () => undefined,
      showQuickPick: async items => items[0], showTextDocument: async d => ({ ...editor, document: d }) },
    languages: { createDiagnosticCollection: () => ({ clear() {}, set() {}, dispose() {} }) },
    debug: { registerDebugConfigurationProvider: (t, p) => { controller = p; return disposable(); },
      registerDebugAdapterDescriptorFactory: (t, f) => { factory = f; return disposable(); },
      onDidStartDebugSession: ev('start'), onDidTerminateDebugSession: ev('end'), onDidReceiveDebugSessionCustomEvent: ev('custom'),
      onDidChangeActiveStackItem: ev('stack'), startDebugging: async (folder, conf, options) => { started.push(conf); requests.push({startDebugOptions:options}); return true; }, stopDebugging: async () => {} },
    commands: { registerCommand: (id, fn) => { commands[id] = fn; return disposable(); }, executeCommand: async (...args) => { requests.push({command: args}); } },
    workspace: { getConfiguration: () => ({ get: (k, d) => settings[k] ?? d }), textDocuments: [doc],
      getWorkspaceFolder: () => undefined, openTextDocument: async file => { requests.push({ openFile: file }); return doc; } },
    env: { clipboard: { readText: async () => '' } },
    ThemeColor: class { constructor(id) { this.id = id; } }, StatusBarAlignment: { Left: 1 }, OverviewRulerLane: { Full: 7 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 }, Range: class {}, Diagnostic: class {},
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 }, ViewColumn: { Beside: -2 },
    Uri: { file: p => ({ fsPath: p }), joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }) },
    DebugAdapterInlineImplementation: class { constructor(adapter) { this.adapter = adapter; } },
  };
  const orig = Module._load;
  Module._load = function(req, ...rest) { return req === 'vscode' ? vscode : orig.call(this, req, ...rest); };
  const bundle = path.join(ROOT, 'dist', 'extension.js');
  delete require.cache[require.resolve(bundle)];
  const ext = require(bundle);
  Module._load = orig;
  const state = new Map();
  const ctx = { subscriptions: [], extensionPath: ROOT, extensionUri: { fsPath: ROOT },
    workspaceState: { get: (k, d) => state.get(k) ?? d, update: async (k, v) => state.set(k, v) } };
  ext.activate(ctx);
  controller.panel.post = m => posted.push(m);
  return { controller, factory, provider, commands, posted, started, requests, doc, vscode, ctx, ROOT };
};

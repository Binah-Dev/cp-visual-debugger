// Real VS Code / GDB acceptance for CPH input selection. Run in an isolated workspace.
const vscode = require('vscode');
const fs = require('fs'), path = require('path'), crypto = require('crypto'), assert = require('assert/strict');

exports.run = async () => {
  const root = process.env.CPVIZ_NATIVE_DIR;
  assert(root, 'CPVIZ_NATIVE_DIR must point to an isolated test workspace');
  const evidence = { checks: [], events: [], sessions: [] };
  const disposables = [], sessions = [], events = [], breakpoints = [];
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async (fn, label, timeout = 30000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) { const value = fn(); if (value) return value; await delay(50); }
    throw new Error('Timed out: ' + label);
  };
  const mark = text => { evidence.checks.push(text); console.log('PASS native CPH:', text); };
  const stdoutSince = (session, from = 0) => {
    let output = '';
    for (const e of events.slice(from)) if (e.session === session && e.event === 'cpviz/stdout') {
      output = (e.body.append === false ? '' : output) + e.body.text;
    }
    return output.replace(/\r/g, '');
  };
  let pendingSave;
  try {
    const ext = vscode.extensions.getExtension('cpviz-dev.cp-visual-debugger');
    assert(ext, 'extension must be installed in the real test host');
    await ext.activate();
    evidence.extension = { version: ext.packageJSON.version, path: ext.extensionPath, vscode: vscode.version };
    const buildRoot = path.join(root, 'build');
    const config = vscode.workspace.getConfiguration('cpviz');
    for (const [key, value] of Object.entries({
      'compiler.path': process.env.CPVIZ_NATIVE_COMPILER || 'g++',
      'gdb.path': process.env.CPVIZ_NATIVE_GDB || 'gdb', 'build.dir': buildRoot,
      'debug.stopAtEntry': false, 'trace.maxSeconds': 20,
    })) await config.update(key, value, vscode.ConfigurationTarget.Global);
    disposables.push(vscode.debug.onDidStartDebugSession(s => {
      if (s.type === 'cpviz') { sessions.push(s); evidence.sessions.push({ id: s.id, inputLabel: s.configuration.__cpvizInputLabel }); }
    }));
    disposables.push(vscode.debug.onDidReceiveDebugSessionCustomEvent(e => {
      if (e.session.type === 'cpviz') { events.push(e); evidence.events.push({ session: e.session.id, event: e.event, body: e.body }); }
    }));

    const sourceFile = path.join(root, 'main.cpp');
    const source = ['#include <cstdio>', 'int main() {', '    int sample = 0;',
      '    if (scanf("%d", &sample) != 1) return 2;', '    printf("RESULT %d\\n", sample);', '    return 0;', '}', ''].join('\n');
    fs.writeFileSync(sourceFile, source);
    fs.writeFileSync(path.join(root, 'main.in'), '999\n');
    const cphDir = path.join(root, '.cph');
    fs.mkdirSync(cphDir);
    const problemFile = path.join(cphDir, '.main.cpp_' + crypto.createHash('md5').update(sourceFile).digest('hex') + '.prob');
    const problem = { name: 'Local: native CPH fixture', srcPath: sourceFile, url: sourceFile,
      group: 'local', local: true, interactive: false,
      tests: [{ id: 101, input: '42\n', output: 'RESULT 42\n' }, { id: 102, input: '84\n', output: 'RESULT 84\n' }] };
    const saveProblem = () => fs.writeFileSync(problemFile, JSON.stringify(problem));
    saveProblem();
    const doc = await vscode.workspace.openTextDocument(sourceFile);
    await vscode.window.showTextDocument(doc, { preview: false });
    const printLine = source.split('\n').findIndex(line => line.includes('printf'));
    const bp = new vscode.SourceBreakpoint(new vscode.Location(doc.uri, new vscode.Position(printLine, 0)));
    breakpoints.push(bp); vscode.debug.addBreakpoints([bp]);

    const startAndRead = async expected => {
      const index = sessions.length;
      await vscode.commands.executeCommand('cpviz.debug');
      const session = await waitFor(() => sessions[index], 'debug session ' + index);
      await waitFor(() => events.find(e => e.session === session && e.event === 'cpviz/stopped'), 'scanf completed');
      const value = await session.customRequest('cpviz/eval', { expr: 'sample' });
      assert.equal(value.text ?? value.value, String(expected));
      return session;
    };
    const pickIndex = async index => {
      // Drive the real QuickPick; the next launch verifies what the user selected.
      const selection = vscode.commands.executeCommand('cpviz.selectInput');
      await delay(350);
      for (let i = 0; i < index; i++) await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      await Promise.race([selection, delay(5000).then(() => { throw new Error('Input QuickPick did not close'); })]);
    };

    const first = await startAndRead(42);
    assert.equal(first.configuration.__cpvizInputLabel, 'CPH 样例 1');
    mark('default compile/debug reads CPH case 1 instead of conflicting main.in');
    await vscode.debug.stopDebugging(first);
    await pickIndex(1);
    const second = await startAndRead(84);
    assert.equal(second.configuration.__cpvizInputLabel, 'CPH 样例 2');
    mark('real input QuickPick selects CPH case 2 and GDB receives its input');

    // Model CPH's delayed disk save, while also moving the selected case to index 0.
    pendingSave = setTimeout(() => {
      problem.tests = [{ id: 102, input: '126\n', output: 'RESULT 126\n' }, problem.tests[0]];
      saveProblem();
    }, 400);
    const recordIndex = sessions.length;
    await vscode.commands.executeCommand('cpviz.record');
    const recording = await waitFor(() => sessions[recordIndex], 'recording session');
    const ready = await waitFor(() => events.find(e => e.session === recording && e.event === 'cpviz/traceReady'), 'CPH trace', 45000);
    assert.equal(stdoutSince(recording), 'RESULT 126\n');
    assert.equal(recording.configuration.__cpvizInputLabel, 'CPH 样例 1');
    mark('record waits for delayed CPH save and follows selected case ID and label after reordering');

    problem.tests[0] = { id: 102, input: '168\n', output: 'RESULT 168\n' };
    saveProblem();
    const records = fs.readFileSync(ready.body.file, 'utf8').trim().split('\n').map(JSON.parse);
    const target = records.find(r => r.l === printLine + 1 && !r.e);
    assert(target, 'trace must contain the output line');
    const beforeReplay = events.length;
    await recording.customRequest('cpviz/replayTo', { step: target.s });
    await waitFor(() => events.slice(beforeReplay).find(e => e.session === recording && e.event === 'cpviz/stopped'), 'CPH replay');
    const replayValue = await recording.customRequest('cpviz/eval', { expr: 'sample' });
    assert.equal(replayValue.text ?? replayValue.value, '126');
    assert.equal(stdoutSince(recording, beforeReplay), '');
    mark('replay retains recorded CPH input snapshot despite later external edits');
    await vscode.debug.stopDebugging(recording);

    const buildDir = path.join(buildRoot, crypto.createHash('sha1').update(path.resolve(sourceFile).toLowerCase()).digest('hex').slice(0, 10));
    const outputFile = path.join(buildDir, 'output.txt');
    await vscode.commands.executeCommand('cpviz.run');
    await waitFor(() => fs.existsSync(outputFile) && fs.readFileSync(outputFile, 'utf8').replace(/\r/g, '') === 'RESULT 168\n', 'Ctrl+F5 output');
    assert.equal(fs.readFileSync(path.join(buildDir, 'input.txt'), 'utf8'), '168\n');
    mark('ordinary compile/run rereads updated selected CPH input and produces expected output');
    await vscode.commands.executeCommand('cpviz.openPanel');
    fs.writeFileSync(path.join(root, 'stage.json'), JSON.stringify({ stage: 'cph-run', sourceFile,
      expectedInputLabel: 'CPH 样例 1', expectedStdout: 'RESULT 168', expectedComparison: '与 CPH 样例 1 比对：答案正确' }));
    if (process.env.CPVIZ_NATIVE_CPH_UI === '1') {
      await waitFor(() => fs.existsSync(path.join(root, 'ui-result.json')), 'native panel inspection', 30000);
      evidence.ui = JSON.parse(fs.readFileSync(path.join(root, 'ui-result.json'), 'utf8'));
      assert(evidence.ui.ok, JSON.stringify(evidence.ui));
      mark('native panel displays selected CPH case, current output and answer comparison');
    }

    await pickIndex(2); // The existing .in follows the two CPH entries.
    const manual = await startAndRead(999);
    assert.equal(manual.configuration.__cpvizInputLabel, 'main.in');
    mark('explicit manual file choice remains authoritative when CPH samples exist');
    await vscode.debug.stopDebugging(manual);
    evidence.ok = true;
  } catch (error) {
    evidence.ok = false; evidence.error = error.stack || String(error); throw error;
  } finally {
    clearTimeout(pendingSave);
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen').catch(() => {});
    vscode.debug.removeBreakpoints(breakpoints);
    for (const session of sessions) await vscode.debug.stopDebugging(session).catch(() => {});
    for (const disposable of disposables) disposable.dispose();
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(evidence, null, 2));
  }
};

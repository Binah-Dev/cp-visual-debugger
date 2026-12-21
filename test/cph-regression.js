// Test the built controller against actual CPH files. Ctrl+F5 cases use real GCC/programs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { create } = require('./helpers/controller-host');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-cph-regression-'));
const program = '#include <cstdio>\nint main(){int n; if(scanf("%d",&n)!=1)return 2; printf("%d\\n",n*2);}\n';

function fixture(name, code = program, settings = {}) {
  const dir = path.join(TEMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, 'main.cpp');
  fs.writeFileSync(source, code);
  const h = create(source, {
    'compiler.path': process.env.CXX || 'g++', 'build.dir': path.join(dir, 'build'),
    'run.timeoutSeconds': 3, ...settings,
  });
  return { ...h, source, dir, c: h.controller };
}

function problemFile(source, dir = path.join(path.dirname(source), '.cph'), hashSource = source) {
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `.${path.basename(source)}_${createHash('md5').update(hashSource).digest('hex')}.prob`);
}

function writeProblem(file, source, tests) {
  fs.writeFileSync(file, JSON.stringify({ name: 'CPH regression', srcPath: source, tests }, null, 2));
}

const sample = (id, input, output) => ({ id, input, output });

function forbidPicker(h) {
  h.vscode.window.showQuickPick = async () => { throw new Error('Automatic CPH selection must not open a picker'); };
}

async function automaticCph() {
  const h = fixture('default-priority');
  fs.writeFileSync(path.join(h.dir, 'main.in'), '999\n');
  const file = problemFile(h.source);
  writeProblem(file, h.source, [sample(11, '3\n', '6\n'), sample(22, '7\n', '14\n')]);
  forbidPicker(h);
  const choice = await h.c.inputs.resolve(h.source);
  assert.equal(choice.kind, 'cph');
  assert.equal(choice.testId, 11);
  assert.equal(choice.index, 0);
  assert.deepEqual(await h.c.inputs.read(h.source, choice), {
    stdinFile: null, stdinText: '3\n', expectedOutput: '6\n', inputLabel: 'CPH 样例 1',
  });
  console.log('PASS two CPH cases take priority over a conflicting .in without opening a picker');
}

async function sourceIdentityAndCase() {
  const h = fixture('source-identity');
  const oldSource = path.join(TEMP, 'old-migration', 'main.cpp');
  // Even a correctly named hash must not override the problem's actual srcPath.
  const wrongFile = problemFile(h.source);
  writeProblem(wrongFile, oldSource, [sample('old', '999\n', '1998\n')]);
  const validFile = problemFile(h.source, undefined, h.source + '-alternate-hash');
  writeProblem(validFile, h.source, [sample('current', '8\n', '16\n')]);
  forbidPicker(h);
  const choice = await h.c.inputs.resolve(h.source);
  assert.equal(choice.file, validFile);
  assert.equal(choice.testId, 'current');
  assert.equal((await h.c.inputs.read(h.source, choice)).stdinText, '8\n');
  console.log('PASS migrated CPH data with the same source basename is rejected by srcPath');

  if (process.platform === 'win32') {
    const drive = fixture('drive-letter-case');
    const alternate = drive.source[0] === drive.source[0].toUpperCase()
      ? drive.source[0].toLowerCase() + drive.source.slice(1)
      : drive.source[0].toUpperCase() + drive.source.slice(1);
    assert.notEqual(alternate, drive.source);
    const file = problemFile(drive.source, undefined, alternate);
    writeProblem(file, alternate, [sample('case', '9\n', '18\n')]);
    forbidPicker(drive);
    const selected = await drive.c.inputs.resolve(drive.source);
    assert.equal(selected.kind, 'cph');
    assert.equal(selected.file, file);
    assert.equal((await drive.c.inputs.read(drive.source, selected)).stdinText, '9\n');
    console.log('PASS Windows drive-letter casing changes the hash without losing the correct CPH data');
  }
}

async function emptyInputAndRememberedId() {
  const h = fixture('remembered-id');
  const file = problemFile(h.source);
  const first = sample('empty', '', 'EMPTY\n');
  const second = sample(0, '21\n', '42\n');
  writeProblem(file, h.source, [first, second]);
  const defaultChoice = await h.c.inputs.resolve(h.source);
  assert.equal(defaultChoice.kind, 'cph');
  assert.equal((await h.c.inputs.read(h.source, defaultChoice)).stdinText, '');
  h.vscode.window.showQuickPick = async items => items.find(item => item.choice?.kind === 'cph' && item.choice.index === 1);
  const chosen = await h.c.inputs.pick(h.source);
  assert.equal(chosen.testId, 0, 'a numeric zero test ID must remain a valid remembered identity');
  writeProblem(file, h.source, [second, first]);
  const reordered = h.c.inputs.remembered(h.source);
  assert.equal(reordered.testId, 0);
  assert.equal(reordered.index, 0);
  assert.equal((await h.c.inputs.read(h.source, reordered)).stdinText, '21\n');
  writeProblem(file, h.source, [first]);
  assert.equal(h.c.inputs.remembered(h.source), undefined);
  let warning;
  h.vscode.window.showWarningMessage = async text => { warning = text; };
  assert.equal(await h.c.inputs.read(h.source, reordered), undefined);
  assert.match(warning, /已删除|无法读取/);
  forbidPicker(h);
  const fallback = await h.c.inputs.resolve(h.source);
  assert.equal(fallback.testId, 'empty');
  assert.equal((await h.c.inputs.read(h.source, fallback)).stdinText, '');
  console.log('PASS empty input is valid; remembered testId survives reorder and deletion safely selects a remaining case');
}

async function freshDebugAndRecord() {
  const h = fixture('fresh-debug-record');
  const file = problemFile(h.source);
  writeProblem(file, h.source, [sample('live', '1\n', '2\n')]);
  forbidPicker(h);
  // v0.2.0 reads saved CPH updates immediately without a fixed 650ms sleep.
  writeProblem(file, h.source, [sample('live', '15\n', '30\n')]);
  const t0 = Date.now();
  await h.c.startDebug(false);
  const readElapsed = Date.now() - t0;
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].sourceFile, h.source);
  assert.equal(h.started[0].stdinFile, null);
  assert.equal(h.started[0].stdinText, '15\n');
  assert.equal(h.started[0].record, false);
  assert.ok(readElapsed < 3000, `launch config should not stall on a sleep (took ${readElapsed}ms)`);

  // Verify InputManager.read itself is fast (< 250ms) and picks up updated CPH content immediately.
  writeProblem(file, h.source, [sample('live', '31\n', '62\n')]);
  const r0 = Date.now();
  const choice = await h.c.inputs.resolve(h.source);
  const readData = await h.c.inputs.read(h.source, choice);
  const dt = Date.now() - r0;
  assert.equal(readData.stdinText, '31\n');
  assert.ok(dt < 250, `CPH read must not sleep 650ms (took ${dt}ms)`);

  await h.c.record();
  assert.equal(h.started.length, 2);
  assert.equal(h.started[1].stdinText, '31\n');
  assert.equal(h.started[1].record, true);
  assert.match(h.started[1].__cpvizInputLabel, /CPH/);

  writeProblem(file, h.source, [sample('other', '999\n', '1998\n'), sample('live', '44\n', '88\n')]);
  await h.c.startDebug(false);
  assert.equal(h.started.length, 3);
  assert.equal(h.started[2].stdinText, '44\n', 'the stable test ID must follow the reordered case');
  assert.equal(h.started[2].__cpvizInputLabel, 'CPH 样例 2', 'the input label must describe the case index actually read');
  console.log('PASS debug and record immediately read fresh CPH edits and reordered case labels with zero sleep');
}

async function legacyFallbacks() {
  const h = fixture('legacy-fallback');
  const input = path.join(h.dir, 'main.in');
  fs.writeFileSync(input, '5\n');
  forbidPicker(h);
  const selected = await h.c.inputs.resolve(h.source);
  assert.deepEqual(selected, { kind: 'file', file: input });
  assert.deepEqual(await h.c.inputs.read(h.source, selected), { stdinFile: input });
  h.vscode.env.clipboard.readText = async () => 'clipboard-value\n';
  h.vscode.window.showQuickPick = async items => items.find(item => item.choice?.kind === 'clipboard');
  const clipboard = await h.c.inputs.resolve(h.source, true);
  assert.deepEqual(await h.c.inputs.read(h.source, clipboard), { stdinFile: null, stdinText: 'clipboard-value\n' });
  h.vscode.window.showQuickPick = async items => items.find(item => item.choice?.kind === 'none');
  const none = await h.c.inputs.resolve(h.source, true);
  assert.deepEqual(await h.c.inputs.read(h.source, none), { stdinFile: null, stdinText: '' });
  assert.deepEqual(h.c.inputs.remembered(h.source), { kind: 'none' });
  console.log('PASS without CPH, file input, clipboard input, and no input retain their previous behavior');
}

async function customSaveLocation() {
  const h = fixture('custom-save-location');
  const custom = path.join(h.dir, 'shared-problems');
  const resourceOverride = path.join(h.dir, 'resource-override');
  const file = problemFile(h.source, custom);
  writeProblem(file, h.source, [sample('custom', '17\n', '34\n')]);
  writeProblem(problemFile(h.source, resourceOverride), h.source, [sample('wrong-resource', '555\n', '1110\n')]);
  writeProblem(problemFile(h.source), h.source, [sample('default', '999\n', '1998\n')]);
  const original = h.vscode.workspace.getConfiguration;
  const requestedResources = [];
  h.vscode.workspace.getConfiguration = (section, resource) => {
    if (section !== 'cph') return original(section, resource);
    requestedResources.push(resource);
    return { get: (name, fallback) => name === 'general.saveLocation' ? (resource ? resourceOverride : custom) : fallback };
  };
  forbidPicker(h);
  const choice = await h.c.inputs.resolve(h.source);
  assert.equal(choice.file, file);
  assert.ok(requestedResources.length > 0);
  assert.ok(requestedResources.every(resource => resource === undefined), 'read the same unscoped CPH configuration as CPH itself');
  assert.equal((await h.c.inputs.read(h.source, choice)).stdinText, '17\n');
  console.log('PASS unscoped cph.general.saveLocation matches CPH itself and ignores a conflicting resource override');
}

async function changedSaveLocation() {
  const h = fixture('changed-save-location');
  const firstDir = path.join(h.dir, 'first-location');
  const secondDir = path.join(h.dir, 'second-location');
  const firstFile = problemFile(h.source, firstDir);
  const secondFile = problemFile(h.source, secondDir);
  writeProblem(firstFile, h.source, [sample('stable', '23\n', '46\n')]);
  writeProblem(secondFile, h.source, [sample('stable', '29\n', '58\n')]);
  let location = firstDir;
  const original = h.vscode.workspace.getConfiguration;
  h.vscode.workspace.getConfiguration = (section, resource) => section === 'cph'
    ? { get: (name, fallback) => name === 'general.saveLocation' ? location : fallback }
    : original(section, resource);
  forbidPicker(h);
  const first = await h.c.inputs.resolve(h.source);
  assert.equal(first.file, firstFile);
  assert.equal((await h.c.inputs.read(h.source, first)).stdinText, '23\n');
  location = secondDir;
  const remembered = h.c.inputs.remembered(h.source);
  assert.equal(remembered.file, secondFile, 'remembered CPH identity must move to the currently configured directory');
  assert.equal(remembered.testId, 'stable');
  const selected = await h.c.inputs.resolve(h.source);
  assert.equal(selected.file, secondFile);
  assert.equal((await h.c.inputs.read(h.source, selected)).stdinText, '29\n');
  console.log('PASS changing CPH saveLocation relocates remembered test IDs and reads the new problem file');
}

async function authoritativeEmptyProblem() {
  const h = fixture('authoritative-empty');
  const input = path.join(h.dir, 'main.in');
  fs.writeFileSync(input, '5\n');
  writeProblem(problemFile(h.source), h.source, []);
  writeProblem(problemFile(h.source, undefined, h.source + '-stale-hash'), h.source,
    [sample('stale', '999\n', '1998\n')]);
  forbidPicker(h);
  const selected = await h.c.inputs.resolve(h.source);
  assert.deepEqual(selected, { kind: 'file', file: input },
    'a valid exact-hash problem with zero tests must not revive old same-source test cases');
  assert.deepEqual(await h.c.inputs.read(h.source, selected), { stdinFile: input });
  console.log('PASS an authoritative empty CPH problem falls back to .in without reviving stale alternate-hash cases');
}

async function realRunAndComparison() {
  const h = fixture('real-ctrl-f5');
  const file = problemFile(h.source);
  fs.writeFileSync(path.join(h.dir, 'main.in'), '999\n');
  forbidPicker(h);
  const run = async () => {
    const marker = h.requests.length;
    const logMarker = h.c.log.length;
    await h.c.runOnly();
    const deadline = Date.now() + 15000;
    while (!h.requests.slice(marker).some(r => r.command?.[0] === 'cpviz.panel.focus')) {
      if (Date.now() > deadline) throw new Error('Real Ctrl+F5 run did not finish: ' + JSON.stringify(h.c.log.slice(logMarker)));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return h.c.log.slice(logMarker);
  };
  writeProblem(file, h.source, [sample('run', '41\n', '82\n')]);
  let log = await run();
  assert.equal(h.c.stdout.trim(), '82');
  assert.ok(log.some(e => /CPH 样例 1/.test(e.text) && /答案正确/.test(e.text)));
  writeProblem(file, h.source, [sample('run', '43\n', '86\n')]);
  log = await run();
  assert.equal(h.c.stdout.trim(), '86');
  assert.ok(log.some(e => /答案正确/.test(e.text)));
  writeProblem(file, h.source, [sample('run', '43\n', '87\n')]);
  log = await run();
  assert.equal(h.c.stdout.trim(), '86');
  assert.ok(log.some(e => /答案错误/.test(e.text) && /期望：87/.test(e.text) && /实际：86/.test(e.text)));
  console.log('PASS real GCC/Ctrl+F5 consumes current CPH input and compares current expected output across three runs');
}

(async () => {
  await automaticCph();
  await sourceIdentityAndCase();
  await emptyInputAndRememberedId();
  await freshDebugAndRecord();
  await legacyFallbacks();
  await customSaveLocation();
  await changedSaveLocation();
  await authoritativeEmptyProblem();
  await realRunAndComparison();
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  console.log(`CPH regression artifacts: ${TEMP}`);
});

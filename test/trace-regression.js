// Runs the actual GDB recorder, then reconstructs its output with the production TraceStore.
// Requires g++ and Python-enabled gdb on PATH (or CXX/GDB environment overrides).
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-trace-regression-'));
const unix = p => p.replace(/\\/g, '/');
for (const file of ['trace', 'subscripts']) {
  esbuild.buildSync({ entryPoints: [path.join(root, 'src', file + '.ts')], outfile: path.join(dir, file + '.cjs'), platform: 'node', format: 'cjs', bundle: true, logLevel: 'silent' });
}
const { TraceStore } = require(path.join(dir, 'trace.cjs'));
const { scanSubscripts } = require(path.join(dir, 'subscripts.cjs'));
fs.copyFileSync(path.join(root, 'gdb', 'cpviz.py'), path.join(dir, 'cpviz.py'));

function run(command, args, { input, exitCode = 0 } = {}) {
  const r = spawnSync(command, args, { input, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.ifError(r.error);
  assert.equal(r.status, exitCode, `${command}: ${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function record(name, { input, exitCode = 0 } = {}) {
  const source = fs.readFileSync(path.join(__dirname, 'progs', 'regression-trace', name + '.cpp'), 'utf8');
  const cpp = path.join(dir, name + '.cpp');
  const exe = path.join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
  const trace = path.join(dir, name + '.ndjson');
  fs.writeFileSync(cpp, source);
  run(process.env.CXX || 'g++', ['-std=c++17', '-g', '-O0', cpp, '-o', exe]);
  const baseline = run(exe, [], { input, exitCode }).trim();
  const inputPath = path.join(dir, name + '.in');
  if (input !== undefined) fs.writeFileSync(inputPath, input);
  const start = input === undefined ? 'start' : `start < "${unix(inputPath)}"`;
  const script = path.join(dir, name + '.gdb');
  fs.writeFileSync(script, [
    'set pagination off', 'set confirm off', `file "${unix(exe)}"`,
    `source ${unix(path.join(dir, 'cpviz.py'))}`, start,
    'cpviz-trace-start ' + JSON.stringify({ mode: 'record', out: unix(trace), maxSeconds: 30, subs: scanSubscripts(source) }),
    'continue', 'cpviz-trace-status {}', '',
  ].join('\n'));
  const output = run(process.env.GDB || 'gdb', ['-q', '-nx', '-batch', '-x', script]);
  fs.writeFileSync(path.join(dir, name + '.log'), output);
  assert.equal(output.match(/^RESULT[^\r\n]*/m)?.[0], baseline, 'Recording must preserve program output');
  const store = TraceStore.load(trace);
  assert.equal(store.meta.errors, 0);
  assert.equal(store.meta.exitCode, exitCode);
  assert.ok(store.length > 0);
  return { source, store, exe, start, baseline };
}

function replay(recording, target, expression) {
  const { store, exe, start, baseline } = recording;
  const script = path.join(dir, `replay-${path.basename(exe)}-${target}.gdb`);
  fs.writeFileSync(script, [
    'set pagination off', 'set confirm off', `file "${unix(exe)}"`,
    `source ${unix(path.join(dir, 'cpviz.py'))}`, start,
    'cpviz-trace-start ' + JSON.stringify({ mode: 'replay', target }), 'continue',
    `python print('REPLAY ' + json.dumps({'line':gdb.newest_frame().find_sal().line,'fn':gdb.newest_frame().name(),'value':summary(gdb.parse_and_eval(${JSON.stringify(expression)})),'raw':str(int(gdb.parse_and_eval(${JSON.stringify(expression)})))}))`,
    'cpviz-trace-status {}', 'cpviz-trace-clear {}', 'continue', '',
  ].join('\n'));
  const output = run(process.env.GDB || 'gdb', ['-q', '-nx', '-batch', '-x', script]);
  fs.writeFileSync(script + '.log', output);
  const actual = JSON.parse(output.match(/^REPLAY ([^\r\n]*)/m)[1]);
  assert.equal(actual.line, store.info(target).line);
  assert.equal(actual.fn, store.info(target).fn);
  assert.equal(actual.value, store.resolve(expression, target));
  assert.equal(actual.raw, store.resolve(expression, target, true), 'Condition values must agree with native GDB integers');
  assert.match(output, /"done":true/);
  assert.equal(output.match(/^RESULT[^\r\n]*/m)?.[0], baseline, 'Replay must preserve output after resuming');
}

const side = record('side-effects');
assert.ok(side.store.state(side.store.length - 1).arrays.some(a => a.base === 'a' && a.cells.some(c => c[0] === '[7]' && c[1] === '23')), 'Pure nested integer indexing must still be recorded');
const scopeRecording = record('scopes');
const { source, store } = scopeRecording;
const seen = new Map();
const childIds = new Set();
const recursionIds = new Set();
const replaySteps = [];
for (let s = 0; s < store.length; s++) {
  const line = source.split('\n')[store.lines[s] - 1];
  const check = /CHECK ([\w-]+)/.exec(line)?.[1];
  if (!check) continue;
  seen.set(check, (seen.get(check) || 0) + 1);
  let expected = check === 'inner-scope' ? '20' : '10';
  if (check === 'child') expected = store.resolve('value', s);
  if (check === 'recursion-return') expected = String(100 + Number(store.resolve('depth', s)));
  assert.equal(store.resolve('a[0]', s), expected, `${check} step ${s}`);
  assert.equal(store.resolve('::a[0]', s), '7', `${check} must preserve global samples`);
  const arrays = store.state(s).arrays;
  const localArray = arrays.find(a => a.base === 'a' && a.scope === 'local');
  assert.equal(localArray?.cells[0][1], expected);
  if (check === 'child') childIds.add(localArray.id);
  if (check === 'recursion-return') recursionIds.add(localArray.id);
  if (check === 'child' || check === 'recursive-caller-return' || (check === 'recursion-return' && store.resolve('depth', s) === '1')) replaySteps.push(s);
  assert.ok(arrays.some(a => a.base === 'a' && a.scope === 'global' && a.cells[0][1] === '7'));
}
assert.equal(seen.get('child'), 2, 'Both distinct child invocations were checked');
assert.equal(seen.get('recursion-return'), 3, 'Every recursion frame was checked');
assert.equal(childIds.size, 2, 'Repeated calls must have distinct local-array identities');
assert.equal(recursionIds.size, 3, 'Recursion must keep every local-array identity');
for (const check of ['caller-return', 'inner-scope', 'outer-scope', 'second-call-return', 'recursive-caller-return']) assert.equal(seen.get(check), 1);
for (const step of replaySteps) replay(scopeRecording, step, 'a[0]');

const life = record('lifetimes');
const lifetimeIds = new Set();
let wideStep;
for (let s = 0; s < life.store.length; s++) {
  const check = /CHECK ([\w-]+)/.exec(life.source.split('\n')[life.store.lines[s] - 1])?.[1];
  if (check === 'loop-lifetime') {
    const iteration = Number(life.store.resolve('iteration', s));
    assert.equal(life.store.resolve(`a[${iteration}]`, s), String(iteration * 10 + iteration));
    assert.equal(life.store.resolve(`a[${1 - iteration}]`, s), undefined, 'An unobserved cell in a new object must not reuse an old lifetime');
    lifetimeIds.add(life.store.state(s).arrays.find(a => a.base === 'a').id);
  }
  if (['vector-shrink', 'vector-clear', 'vector-regrow'].includes(check)) assert.equal(life.store.resolve('values[2]', s), undefined);
  if (['vector-clear', 'vector-regrow'].includes(check)) assert.equal(life.store.resolve('values[0]', s), undefined);
  if (check === 'nested-clear') assert.equal(life.store.resolve('grid[0][1]', s), undefined);
  if (check === 'string-clear') assert.equal(life.store.resolve('text[1]', s), undefined);
  if (check === 'wide-comparison') wideStep = s;
}
assert.equal(lifetimeIds.size, 2);
assert.ok(wideStep !== undefined);
assert.ok('error' in life.store.gotoCond('big == smaller', wideStep));
assert.ok('step' in life.store.gotoCond('big > smaller', wideStep));
assert.ok('step' in life.store.gotoCond('big == 9007199254740993', wideStep));
assert.ok('step' in life.store.gotoCond('big > 1e9', wideStep));
for (const condition of [
  'negative == -9007199254740993', 'negative < smaller', 'big > negative',
  'positive > small_negative', 'small_negative < 0',
  'maximum == 9223372036854775807', 'minimum == -9223372036854775808',
  'limits[0] == -9223372036854775808', 'limits[1] == 9223372036854775807',
  'minimum < maximum', 'maximum == INF', 'minimum == -INF',
]) assert.ok('step' in life.store.gotoCond(condition, wideStep), condition);
assert.equal(life.store.resolve('maximum', wideStep), '∞');
assert.equal(life.store.resolve('minimum', wideStep), '-∞');
replay(life, wideStep, 'big');
replay(life, wideStep, 'maximum');
replay(life, wideStep, 'minimum');

const inputRecording = record('input-exit', { input: '3\n5 7 9\n', exitCode: 2 });
const inputStep = inputRecording.store.lines.findIndex(line => inputRecording.source.split('\n')[line - 1].includes('CHECK replay-input'));
assert.ok(inputStep >= 0);
assert.equal(inputRecording.store.resolve('sum', inputStep), '21');
replay(inputRecording, inputStep, 'sum');

const legacy = path.join(dir, 'legacy.ndjson');
fs.writeFileSync(legacy, JSON.stringify({ s: 0, l: 1, f: 'main', d: 0, x: { 'a[0]': '42' } }) + '\n');
assert.equal(TraceStore.load(legacy).resolve('a[0]', 0), '42');
assert.equal(TraceStore.load(legacy).state(0).arrays[0].scope, undefined);
console.log('PASS trace regressions: safe sampling, calls, overloads, scopes, recursion, lifetimes, container removal/regrowth, exact integer conditions, native replay, stdin/nonzero exit, legacy traces');
console.log('Evidence:', dir);

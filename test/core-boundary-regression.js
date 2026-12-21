// New edge cases against real GCC/GDB and the built DAP adapter. No debugger mocks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('./dap-client');
const ROOT = path.resolve(__dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-core-boundary-'));
require('../node_modules/esbuild').buildSync({
  entryPoints: [path.join(ROOT, 'src/mi.ts'), path.join(ROOT, 'src/toolchain.ts')],
  outdir: TEMP, bundle: true, platform: 'node', format: 'cjs',
});
const { Gdb } = require(path.join(TEMP, 'mi.js'));
const toolchain = require(path.join(TEMP, 'toolchain.js'));
const COMPILER = toolchain.resolveCompiler(process.env.CXX || 'g++');
const GDB = toolchain.resolveGdb(process.env.GDB || '', COMPILER);
const NEWLINE = process.platform === 'win32' ? '\r\n' : '\n';
const sessions = new Set();

async function timeout(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), 30000);
    })]);
  } finally { clearTimeout(timer); }
}
const request = (c, command, args = {}) => timeout(c.req(command, args), command);
const stdout = (c, from = 0) => c.events.slice(from)
  .filter(e => e.event === 'output' && e.body.category === 'stdout').map(e => e.body.output).join('');
const panelOutput = (c, from = 0) => c.events.slice(from)
  .filter(e => e.event === 'cpviz/stdout').map(e => e.body.text).join('');

async function launch(name, code, extra = {}, breakpointMarker) {
  const file = path.join(TEMP, name);
  fs.writeFileSync(file, code);
  const c = new Client(process.execPath, [path.join(ROOT, 'dist/standalone.js')], process.env);
  sessions.add(c);
  await request(c, 'initialize', { adapterID: 'cpviz', pathFormat: 'path' });
  const r = await request(c, 'launch', {
    sourceFile: file, compilerPath: COMPILER, compilerFlags: ['-std=c++17', '-g', '-O0'],
    gdbPath: GDB, pythonScript: path.join(ROOT, 'gdb/cpviz.py'),
    printerDirs: toolchain.printerDirs(COMPILER), buildRoot: path.join(TEMP, 'build'), ...extra,
  });
  assert.equal(r.success, true, r.message);
  await c.waitEvent('initialized');
  if (breakpointMarker) {
    const line = code.split('\n').findIndex(text => text.includes(breakpointMarker)) + 1;
    assert.ok(line > 0);
    const b = await request(c, 'setBreakpoints', { source: { path: file }, breakpoints: [{ line }] });
    assert.equal(b.body.breakpoints[0].verified, true);
  }
  await request(c, 'configurationDone');
  return c;
}

async function close(c) {
  if (!sessions.delete(c)) return;
  try { await request(c, 'disconnect'); } finally {
    c.p.stdin.end();
    await new Promise(resolve => setTimeout(resolve, 900));
    c.p.kill();
  }
}

async function interruptCorrelation() {
  const g = new Gdb();
  const logs = [];
  g.log = line => logs.push(line);
  g.on('error', error => logs.push(error.message));
  g.start(GDB, ['-q', '-nx', '--interpreter=mi2'], TEMP);
  try {
    await timeout(g.send('-gdb-set pagination off'), 'GDB setup');
    const busy = g.console('python import time; time.sleep(0.25)');
    g.sendNow('-exec-interrupt');
    const queued = g.console('echo QUEUED_COMMAND_RESULT\\n');
    await timeout(busy, 'busy GDB command');
    const answer = await timeout(queued, 'queued GDB command');
    assert.match(answer.console, /QUEUED_COMMAND_RESULT/,
      'the interrupt result must not complete another command');
    const following = await timeout(g.console('echo FOLLOWING_RESULT\\n'), 'following GDB command');
    assert.match(following.console, /FOLLOWING_RESULT/);
    assert.doesNotMatch(following.console, /QUEUED_COMMAND_RESULT/);
  } finally {
    fs.writeFileSync(path.join(TEMP, 'mi.log'), logs.join('\n'));
    g.kill();
  }
  console.log('PASS real GDB interrupt acknowledgements stay separate from queued command results');
}

async function largeOutput() {
  const c = await launch('large-output.cpp', `#include <string>
#include <cstdio>
int main() {
  std::string text(4194303, 'x');
  text += "\\xE4\\xBD\\xA0TAIL\\n";
  fwrite(text.data(), 1, text.size(), stdout);
  return 0;
}
`);
  await c.waitEvent('stopped');
  await request(c, 'continue', { threadId: 1 });
  await c.waitEvent('terminated');
  const expected = 'x'.repeat(4194303) + '你TAIL' + NEWLINE;
  assert.ok(stdout(c) === expected, 'the output tail and split UTF-8 character must survive the 4 MiB boundary');
  assert.ok(panelOutput(c) === expected, 'the panel must receive the same complete output');
  await close(c);
  console.log('PASS stdout larger than 4 MiB retains its exact UTF-8 text and final marker');
}

async function splitOutputAndReplay() {
  const code = `#include <cstdio>
int main() {
  fwrite("\\xE4", 1, 1, stdout);
  fwrite("\\xBD\\xA0TAIL\\n", 1, 7, stdout); // STOP
  return 0;
}
`;
  let c = await launch('split-output.cpp', code, {}, '// STOP');
  await c.waitEvent('stopped');
  assert.equal(stdout(c), '', 'a partial UTF-8 character must wait for its remaining bytes');
  await request(c, 'continue', { threadId: 1 });
  await c.waitEvent('terminated');
  assert.equal(stdout(c), '你TAIL' + NEWLINE);
  await close(c);

  c = await launch('record-output.cpp', code, { record: true, maxSteps: 100, maxSeconds: 10 });
  const trace = await c.waitEvent('cpviz/traceReady');
  assert.ok(trace.body.count > 0);
  assert.equal(stdout(c), '你TAIL' + NEWLINE);
  const assertResetBeforeRun = events => {
    const resets = events.filter(e => e.event === 'cpviz/stdout' && e.body.append === false);
    assert.equal(resets.length, 1, 'each execution must reset the panel output exactly once');
    assert.equal(resets[0].body.text, '');
    const resetIndex = events.indexOf(resets[0]);
    const runningIndex = events.findIndex(e => e.event === 'cpviz/running');
    assert.ok(runningIndex > resetIndex, 'the reset must arrive before the new execution starts');
  };
  assertResetBeforeRun(c.events);
  for (let replay = 0; replay < 2; replay++) {
    const mark = c.events.length;
    assert.equal((await request(c, 'cpviz/replayTo', { step: 0 })).success, true);
    await c.waitEvent('stopped');
    assertResetBeforeRun(c.events.slice(mark));
    assert.equal(panelOutput(c, mark), '', 'old output must be cleared even before replay prints anything');
    await request(c, 'continue', { threadId: 1 });
    await c.waitEvent('cpviz/exited');
    assert.equal(stdout(c, mark), '你TAIL' + NEWLINE, 'replay must reset the decoder and output offset');
    assert.equal(panelOutput(c, mark), '你TAIL' + NEWLINE);
  }
  await close(c);
  console.log('PASS split UTF-8 across stops, recording completion, and replay without stale or duplicate output');
}

async function unsynchronizedCout() {
  const code = `#include <iostream>
int main() {
  std::ios::sync_with_stdio(false);
  std::cin.tie(nullptr);
  std::cout << "BEFORE_BREAKPOINT";
  return 0; // STOP
}
`;
  for (const unbufferedStdout of [true, false]) {
    const c = await launch(`cout-${unbufferedStdout}.cpp`, code, { unbufferedStdout }, '// STOP');
    await c.waitEvent('stopped');
    assert.equal(stdout(c), unbufferedStdout ? 'BEFORE_BREAKPOINT' : '');
    await request(c, 'continue', { threadId: 1 });
    await c.waitEvent('terminated');
    assert.equal(stdout(c), 'BEFORE_BREAKPOINT');
    await close(c);
  }
  console.log('PASS unbuffered cout works after sync_with_stdio(false), while disabled buffering remains unchanged');
}

async function stlExpansion() {
  const code = `#include <vector>
#include <array>
#include <deque>
#include <list>
#include <forward_list>
#include <set>
#include <unordered_set>
#include <map>
#include <unordered_map>
#include <stack>
#include <queue>
#include <bitset>
#include <tuple>
#include <string>
#include <numeric>
using namespace std;
int huge[200001] = {};
int main() {
  vector<int> large(100005); iota(large.begin(), large.end(), 0);
  vector<vector<int>> nested{{1,2},{},{3,4}};
  vector<bool> flags{true,false,true};
  array<int,3> fixed{7,8,9};
  deque<int> deque_values(2500); iota(deque_values.begin(),deque_values.end(),10);
  list<int> list_values{4,5,6}; forward_list<int> forward_values{11,12};
  set<int> set_values{8,3,5}; unordered_set<int> hash_values{17,19};
  map<int,string> map_values{{2,"two"},{4,"four"}};
  unordered_map<string,vector<int>> hash_map{{"a",{6,7}}};
  stack<int> stack_values; stack_values.push(3); stack_values.push(5);
  queue<int> queue_values; queue_values.push(1); queue_values.push(2);
  priority_queue<int> heap_values; heap_values.push(3); heap_values.push(9); heap_values.push(4);
  bitset<130> bits; bits.set(0); bits.set(64); bits.set(129);
  tuple<int,string,vector<int>> tuple_values{12,"hi",{14,15}};
  vector<int> empty_vector; queue<int> empty_queue; priority_queue<int> empty_heap;
  huge[200000]=12345;
  return 0; // STOP
}
`;
  const c = await launch('stl.cpp', code, { defaultCount: 3 }, '// STOP');
  await c.waitEvent('stopped');
  const stack = await request(c, 'stackTrace', { threadId: 1, levels: 1 });
  const scopes = await request(c, 'scopes', { frameId: stack.body.stackFrames[0].id });
  const children = async (ref, extra = {}) => {
    const r = await request(c, 'variables', { variablesReference: ref, ...extra });
    assert.equal(r.success, true, r.message);
    assert.ok(!r.body.variables.some(v => v.name === '错误'), JSON.stringify(r.body));
    return r.body.variables;
  };
  const vars = (await Promise.all(scopes.body.scopes.map(scope => children(scope.variablesReference)))).flat();
  const byName = Object.fromEntries(vars.map(v => [v.name, v]));
  const expand = name => children(byName[name].variablesReference);
  const values = rows => rows.map(v => v.value);
  for (const [name, expected] of Object.entries({
    fixed: ['7', '8', '9'], list_values: ['4', '5', '6'], forward_values: ['11', '12'],
    set_values: ['3', '5', '8'], stack_values: ['3', '5'], queue_values: ['1', '2'],
    heap_values: ['9', '3', '4'], empty_vector: [], empty_queue: [], empty_heap: [],
  })) assert.deepEqual(values(await expand(name)), expected, name);
  assert.deepEqual(values(await expand('hash_values')).sort(), ['17', '19']);
  assert.deepEqual(values(await expand('flags')).map(v => v.toLowerCase()), ['true', 'false', 'true']);
  assert.deepEqual(values(await expand('map_values')), ['"two"', '"four"']);
  const nested = await expand('nested');
  assert.deepEqual(values(await children(nested[0].variablesReference)), ['1', '2']);
  assert.deepEqual(await children(nested[1].variablesReference), []);
  assert.deepEqual(values(await children(nested[2].variablesReference)), ['3', '4']);
  const map = await expand('hash_map');
  assert.deepEqual(values(await children(map[0].variablesReference)), ['6', '7']);
  const tuple = await expand('tuple_values');
  assert.deepEqual(values(tuple).slice(0, 2), ['12', '"hi"']);
  assert.deepEqual(values(await children(tuple[2].variablesReference)), ['14', '15']);
  for (const [name, index, expected] of [
    ['large', 100004, '100004'], ['huge', 200000, '12345'], ['deque_values', 2499, '2509'],
    ['bits', 64, '1'], ['bits', 129, '1'],
  ]) {
    const head = await expand(name);
    assert.equal(head.length, 4, `${name} must use three items plus a lazy range`);
    const tail = await children(head[3].variablesReference, { start: index - 3, count: 1, filter: 'indexed' });
    assert.equal(tail[0].name, `[${index}]`);
    assert.equal(tail[0].value, expected);
  }
  await close(c);
  console.log('PASS 20 STL/array cases: empty, nested, maps, tuples, packed bits and distant lazy pages');
}

(async () => {
  if (process.argv.includes('--replay-output-only')) {
    await splitOutputAndReplay();
    return;
  }
  await interruptCorrelation();
  await largeOutput();
  await splitOutputAndReplay();
  await unsynchronizedCout();
  await stlExpansion();
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const c of sessions) {
    try { await close(c); } catch { c.p.kill(); }
  }
  console.log(`Boundary test artifacts: ${TEMP}`);
});

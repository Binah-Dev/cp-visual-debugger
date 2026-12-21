// Focused v0.2.0 Host/TS regression tests (pure TS modules + controller + real GCC run/runAll/cache/PCH).
// Does not touch gdb/cpviz.py or media/panel.js.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const { create } = require('./helpers/controller-host');

const ROOT = path.resolve(__dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-host-v020-'));

for (const name of ['build', 'subscripts', 'trace']) {
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, 'src', `${name}.ts`)],
    outfile: path.join(TEMP, `${name}.cjs`),
    platform: 'node',
    format: 'cjs',
    bundle: true,
    logLevel: 'silent',
  });
}

const buildMod = require(path.join(TEMP, 'build.cjs'));
const subsMod = require(path.join(TEMP, 'subscripts.cjs'));
const { TraceStore } = require(path.join(TEMP, 'trace.cjs'));

async function testPureHelpers() {
  const src = path.join(TEMP, 'pure.cpp');
  fs.writeFileSync(src, 'int main() { return 0; }\n');
  const h = create(src);
  const { decodeExitCode, diffOutput, compareOutput } = h.ext;

  // decodeExitCode
  assert.deepEqual(decodeExitCode(0, null), { ok: true });
  assert.match(decodeExitCode(0xC0000005, null).reason, /SIGSEGV/);
  assert.match(decodeExitCode(-1073741819, null).reason, /SIGSEGV/);
  assert.match(decodeExitCode(0xC00000FD, null).reason, /栈溢出/);
  assert.match(decodeExitCode(0xC0000094, null).reason, /除零/);
  assert.match(decodeExitCode(0xC0000409, null).reason, /Abort/i);
  assert.match(decodeExitCode(0xC000001D, null).reason, /SIGILL/);
  assert.match(decodeExitCode(3, null).reason, /abort/i);
  assert.match(decodeExitCode(null, 'SIGSEGV').reason, /SIGSEGV/);

  // diffOutput / compareOutput modes
  assert.equal(diffOutput('1   2\n\n3  \r\n', '1 2 3\n', 'token').ok, true);
  assert.equal(diffOutput('1   2\n', '1 2\n', 'exact').ok, false);
  assert.equal(diffOutput('1 2  \r\n\n', '1 2\n', 'exact').ok, true);

  assert.equal(diffOutput('3.1415926\n', '3.1415920\n', 'float', 1e-6).ok, true);
  assert.equal(diffOutput('1000000.5\n', '1000000.0\n', 'float', 1e-6).ok, true);
  assert.equal(diffOutput('3.1415926\n', '3.1425926\n', 'float', 1e-6).ok, false);
  assert.equal(diffOutput('YES\n', 'NO\n', 'float', 1e-6).ok, false);

  const longLine = 'A'.repeat(350);
  const longDiff = diffOutput(longLine, 'B'.repeat(350), 'token');
  assert.equal(longDiff.ok, false);
  assert.ok(longDiff.diffActual.length <= 201, 'diff preview must truncate long lines');
  const [lvl, msg] = compareOutput('86\n', '87\n', 'CPH 样例 1', 'token');
  assert.equal(lvl, 'err');
  assert.match(msg, /答案错误/);
  assert.match(msg, /期望：87/);
  assert.match(msg, /实际：86/);
  console.log('PASS decodeExitCode, diffOutput, and compareOutput (token/exact/float)');
}

function testSubscripts() {
  const code = [
    '#include <vector>',
    'using namespace std;',
    'const int N = 100, M = 100;',
    'int dp[N][M];',
    'vector<int> adj[N];',
    'int main() {',
    "  int limit = 1'000'000;",
    '  int i = 1, j = 2;',
    "  dp[i][j] = 2'500;",
    '  adj[i].push_back(j);',
    '  auto&& [u, w] = pair<int,int>{1, 2};',
    '  return dp[i][j] + limit + u + w;',
    '}',
  ].join('\n');
  const subs = subsMod.scanSubscripts(code);
  assert.equal(subs[4], undefined, 'array declaration int dp[N][M] must be excluded');
  assert.equal(subs[5], undefined, 'container array declaration vector<int> adj[N] must be excluded');
  assert.equal(subs[11], undefined, 'structured binding auto&& [u, w] must be excluded');
  assert.deepEqual(subs[9], [['dp', ['i', 'j']]], 'C++14 digit separator must not break subscript scan');
  assert.deepEqual(subs[10], [['adj', ['i']]]);
  assert.deepEqual(subs[12], [['dp', ['i', 'j']]]);
  console.log('PASS subscripts handles C++14 digit separators and filters declarations/structured bindings');
}

function testTraceStore() {
  const file = path.join(TEMP, 'trace-v020.ndjson');
  const recs = [];
  // Step 0 emits global bindings once; later steps omit g to test incremental global bindings.
  recs.push({ s: 0, l: 10, d: 0, f: 'main', e: true, b: { l: { a: 'L1' }, g: { dist: 'G1' } }, n: ['i'], v: { i: '0' }, x: { 'G1|dist[0]': '0' } });
  for (let s = 1; s < 2000; s++) {
    const line = s % 2 === 0 ? 12 : 14;
    const rec = { s, l: line, d: 0, f: 'main' };
    if (s === 1) rec.n = ['i'];
    if (s % 10 === 0) rec.v = { i: String(s / 10) };
    if (s % 100 === 0) rec.x = { 'G1|dist[0]': String(s) };
    if (s === 1500) rec.b = { l: { a: 'L2' } }; // no g field -> must inherit globalBindings!
    recs.push(rec);
  }
  recs.push({ end: true, steps: 2000, truncated: false, seconds: 0.2, exitCode: 0, errors: 0 });
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n'));

  const t0 = Date.now();
  const ts = TraceStore.load(file);
  assert.equal(ts.length, 2000);
  assert.equal(ts.sub('dist[0]', 1600), '1600', 'global bindings must persist after local-only binding update');
  assert.equal(ts.hitCountAt(12, 10), 5);
  assert.equal(ts.hitCountAt(12, 1999), 999);
  const ch = ts.changesOf('dist[0]');
  assert.equal(ch.length, 20);
  assert.deepEqual(ch[0], [0, '0']);
  assert.deepEqual(ch.at(-1), [1900, '1900']);
  const found = ts.gotoCond('dist[0] == 1500', 0);
  assert.equal(found.step, 1500);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `TraceStore load+queries should be fast (took ${elapsed}ms)`);
  console.log(`PASS TraceStore native bindings, incremental globals, sparse changesOf, hitCountAt (${elapsed}ms)`);
}

async function testBuildCachePchAndDiagnostics() {
  // Pure helpers
  const relC = buildMod.adaptForC('prog.c', './bin/g++', ['-std=c++17', '-O2']);
  assert.equal(relC.compiler, path.join('./bin', 'gcc'));
  assert.deepEqual(relC.flags, ['-std=gnu11', '-O2']);
  const clangC = buildMod.adaptForC('prog.c', 'clang++', ['-std=gnu++20']);
  assert.equal(clangC.compiler, 'clang');
  assert.deepEqual(clangC.flags, ['-std=gnu11']);

  const diags = buildMod.parseDiagnostics([
    'main.cpp:12: undefined reference to `foo()\'',
    'collect2.exe: error: ld returned 1 exit status',
    'main.cpp:5:3: error: expected \';\'',
    'main.cpp:4:1: note: declared here',
  ].join('\n'));
  assert.ok(diags.some(d => d.severity === 'error' && d.line === 12 && /undefined reference/.test(d.message)));
  assert.ok(diags.some(d => d.severity === 'error' && d.line === 5 && d.col === 3));
  assert.ok(diags.some(d => d.severity === 'note' && d.line === 4));

  // Real GCC compile with -MMD SHA-1 header cache + <bits/stdc++.h> PCH
  const bdir = path.join(TEMP, 'build-cache');
  const buildRoot = path.join(TEMP, 'build-root');
  fs.mkdirSync(bdir, { recursive: true });
  const hdr = path.join(bdir, 'val.hpp');
  const src = path.join(bdir, 'main.cpp');
  fs.writeFileSync(hdr, '#pragma once\n#define VAL 1\n');
  fs.writeFileSync(src, '#include <bits/stdc++.h>\n#include "val.hpp"\nusing namespace std;\nint main(){ cout << VAL << "\\n"; }\n');

  const opts = {
    sourceFile: src,
    compiler: process.env.CXX || 'g++',
    flags: ['-std=c++17', '-O2', '-Wall', '-Wextra'],
    buildDir: buildMod.buildDirFor(buildRoot, src),
    buildRoot,
    outputName: 'run_main.exe',
    ioHeader: false,
    usePch: true,
  };
  const b1 = await buildMod.compile(opts);
  assert.equal(b1.ok, true, b1.output);
  assert.equal(b1.skipped, false);
  assert.equal(b1.usedPch, true, 'should automatically build and use bits/stdc++.h PCH');

  const b2 = await buildMod.compile(opts);
  assert.equal(b2.ok, true);
  assert.equal(b2.skipped, true, 'unchanged source + headers must hit -MMD SHA-1 cache');
  assert.equal(b2.ms, 0);

  // Modify header with IDENTICAL byte size (1 -> 2)
  fs.writeFileSync(hdr, '#pragma once\n#define VAL 2\n');
  const b3 = await buildMod.compile(opts);
  assert.equal(b3.ok, true, b3.output);
  assert.equal(b3.skipped, false, 'same-size header edit must invalidate cache via SHA-1');

  const b4 = await buildMod.compile(opts);
  assert.equal(b4.ok, true);
  assert.equal(b4.skipped, true, 'subsequent unchanged compile must hit cache again');
  console.log(`PASS build -MMD SHA-1 header cache, PCH (${b1.ms}ms -> cache 0ms), adaptForC, linker diagnostics`);
}

async function testControllerWireContracts() {
  const dir = path.join(TEMP, 'wire');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'sol.cpp');
  fs.writeFileSync(src, '#include <vector>\nint main(){ std::vector<int> g[5]; int u=0; g[u].push_back(1); return 0; }\n');
  const traceFile = path.join(dir, 'trace.ndjson');
  fs.writeFileSync(traceFile, [
    { s: 0, l: 2, d: 0, f: 'main', e: true, n: ['u'], v: { u: '0' } },
    { s: 1, l: 2, d: 0, f: 'main', v: { u: '1' } },
    { end: true },
  ].map(x => JSON.stringify(x)).join('\n'));

  const h = create(src, { 'build.dir': path.join(dir, 'build'), 'compiler.path': process.env.CXX || 'g++' });
  const c = h.controller;
  const rpcs = [];
  const session = {
    type: 'cpviz',
    configuration: { sourceFile: src },
    customRequest: async (command, args) => {
      rpcs.push({ command, args });
      if (command === 'cpviz/panel') {
        return {
          frame: { func: 'main', line: 2, level: args.frameId ?? 0 },
          vars: [{ scope: 'local', name: 'g', viewShape: 'list', view: { kind: 'array', start: 0, size: 5, items: [] } }],
        };
      }
      if (command === 'cpviz/window') {
        return { kind: args.mode === 'adj' ? 'adj' : 'array', start: args.start ?? 0, size: 5, items: [{ index: args.start ?? 0, value: '42' }] };
      }
      return {};
    },
  };

  c.onSessionStart(session);
  assert.equal(c.stopSeq, 0);

  // 1. Coalesced refreshLive on cpviz/stopped + immediate onDidChangeActiveStackItem(0)
  await c.onCustomEvent({ session, event: 'cpviz/stopped', body: { description: '断点' } });
  assert.equal(c.stopSeq, 1);
  assert.equal(rpcs.filter(r => r.command === 'cpviz/panel').length, 1);
  // VS Code auto-selects top frame immediately after StoppedEvent -> must NOT trigger a second cpviz/panel!
  h.listeners.stack.forEach(fn => fn({ session, frameId: 0 }));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(rpcs.filter(r => r.command === 'cpviz/panel').length, 1, 'initial frame selection must coalesce with cpviz/stopped');
  // Switching to a different frame MUST trigger cpviz/panel, while keeping stopSeq === 1!
  h.listeners.stack.forEach(fn => fn({ session, frameId: 1 }));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(rpcs.filter(r => r.command === 'cpviz/panel').length, 2, 'frame switch must refresh');
  assert.equal(c.stopSeq, 1, 'frame switch must NOT increment stopSeq');
  assert.equal(c.live.stopSeq, 1);

  // 2. Single-card shape change: calls cpviz/window ONLY, NEVER cpviz/panel, emits window + viewShape
  const panelCountBeforeShape = rpcs.filter(r => r.command === 'cpviz/panel').length;
  const postedBeforeShape = h.posted.length;
  await c.onPanelMessage({ type: 'shape', key: 'local:g', shape: 'adj' });
  assert.equal(rpcs.filter(r => r.command === 'cpviz/panel').length, panelCountBeforeShape, 'shape must not trigger full panel refresh');
  assert.equal(rpcs.at(-1).command, 'cpviz/window');
  assert.equal(rpcs.at(-1).args.mode, 'adj');
  const winMsg = h.posted.slice(postedBeforeShape).find(m => m.type === 'window');
  assert.ok(winMsg);
  assert.equal(winMsg.viewShape, 'adj');
  assert.equal(c.live.vars[0].viewShape, 'adj');
  assert.equal(c.stopSeq, 1, 'shape must NOT increment stopSeq');

  // 3. overlayFetch clamps count <= 64 and posts overlayData with stopSeq
  const postedBeforeOverlay = h.posted.length;
  await c.onPanelMessage({ type: 'overlayFetch', key: 'local:dist', scope: 'local', name: 'dist', start: 0, count: 999 });
  assert.equal(rpcs.at(-1).command, 'cpviz/window');
  assert.equal(rpcs.at(-1).args.count, 64, 'overlayFetch count must be clamped to 64');
  const ovMsg = h.posted.slice(postedBeforeOverlay).find(m => m.type === 'overlayData');
  assert.ok(ovMsg);
  assert.equal(ovMsg.key, 'local:dist');
  assert.equal(ovMsg.stopSeq, 1);
  assert.equal(ovMsg.items[0].value, '42');

  // 4. loadTrace + ready include pointers in trace message; diverged replay logs warning
  const postedBeforeTrace = h.posted.length;
  await c.onCustomEvent({ session, event: 'cpviz/traceReady', body: { file: traceFile } });
  const traceMsg = h.posted.slice(postedBeforeTrace).find(m => m.type === 'trace');
  assert.ok(traceMsg && traceMsg.pointers && Array.isArray(traceMsg.pointers.g), 'trace message must include pointers');
  const logBeforeDiv = c.log.length;
  await c.onCustomEvent({ session, event: 'cpviz/replayed', body: { done: true, step: 1, diverged: true, expectLine: 2, expectFunc: 'main', actualLine: 5, actualFunc: 'foo' } });
  assert.ok(c.log.slice(logBeforeDiv).some(e => e.type === 'err' && /偏差/.test(e.text)), 'diverged replay must warn user');

  // 5. applyDiagnostics attaches note as relatedInformation
  c.applyDiagnostics(src, [
    { file: src, line: 2, col: 5, severity: 'error', message: 'boom' },
    { file: src, line: 1, col: 1, severity: 'note', message: 'declared here' },
  ]);
  const list = h.diagnostics.get(src);
  assert.equal(list.length, 1);
  assert.equal(list[0].relatedInformation.length, 1);
  assert.equal(list[0].relatedInformation[0].message, 'declared here');

  // 6. launch.json compilerFlags override still enforces -g and Windows --stack, and kind:'none' sets source cwd
  await c.inputs.remember(src, { kind: 'none' });
  const resolved = await c.resolveDebugConfigurationWithSubstitutedVariables(undefined, {
    type: 'cpviz', request: 'launch', sourceFile: src, compilerFlags: ['-std=c++20', '-O1'],
  });
  assert.ok(resolved, 'resolveDebugConfigurationWithSubstitutedVariables must return config');
  assert.ok(resolved.compilerFlags.includes('-g'), 'overrideFlags must still get -g');
  assert.equal(resolved.cwd, path.dirname(src), 'kind:none debug config must set cwd to source directory for OI freopen');
  if (process.platform === 'win32') {
    assert.ok(resolved.compilerFlags.some(f => f.includes('--stack=')), 'overrideFlags must still get --stack on Windows');
  }

  // 7. Dual-sink popout WebviewPanel sets isTab: true on tab sink and isTab: false on view sink
  await c.onPanelMessage({ type: 'popout' });
  assert.equal(h.createdPanels.length, 1);
  const tab = h.createdPanels[0];
  tab.webview.emitMessage({ type: 'ready' });
  const tabStatus = tab.posted.find(m => m.type === 'status');
  assert.ok(tabStatus && tabStatus.isTab === true, 'tab webview must receive status with isTab: true');

  console.log('PASS controller wire contracts (stopSeq, coalesced refreshLive, single-card shape, overlayFetch, trace.pointers, relatedInfo, popout)');
}

async function testRunAllDebugCaseAndFreopen() {
  const dir = path.join(TEMP, 'run-all');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'judge.cpp');
  fs.writeFileSync(src, [
    '#include <cstdio>',
    'int main(){',
    '  int x;',
    '  if (scanf("%d", &x) != 1) return 1;',
    '  if (x == -1) { volatile int stop = 0; while (!stop) {} }',
    '  if (x == -2) return 3;',
    '  printf("%d\\n", x * 2);',
    '  return 0;',
    '}',
  ].join('\n'));

  const cphDir = path.join(dir, '.cph');
  fs.mkdirSync(cphDir, { recursive: true });
  const probFile = path.join(cphDir, `.judge.cpp_${createHash('md5').update(src).digest('hex')}.prob`);
  fs.writeFileSync(probFile, JSON.stringify({
    name: 'Batch Judge',
    srcPath: src,
    tests: [
      { id: 101, input: '5\n', output: '10\n' },      // AC
      { id: 102, input: '6\n', output: '13\n' },      // WA
      { id: 103, input: '-1\n', output: '0\n' },      // TLE
      { id: 104, input: '-2\n', output: '0\n' },      // RE (exit 3)
      { id: 105, input: '7\n', output: '' },          // SKIP
    ],
  }));

  const h = create(src, {
    'compiler.path': process.env.CXX || 'g++',
    'build.dir': path.join(dir, 'build'),
    'run.timeoutSeconds': 0.35,
  });
  const c = h.controller;
  await c.runAll();

  const finalRunAll = h.posted.filter(m => m.type === 'runAllResult' && !m.running).at(-1);
  assert.ok(finalRunAll, 'runAll must emit final runAllResult');
  assert.equal(finalRunAll.cases.length, 5);
  assert.equal(finalRunAll.cases[0].verdict, 'AC');
  assert.equal(finalRunAll.cases[1].verdict, 'WA');
  assert.equal(finalRunAll.cases[1].diffExpected, '13');
  assert.equal(finalRunAll.cases[1].diffActual, '12');
  assert.equal(finalRunAll.cases[2].verdict, 'TLE');
  assert.equal(finalRunAll.cases[3].verdict, 'RE');
  assert.equal(finalRunAll.cases[3].exitCode, 3);
  assert.equal(finalRunAll.cases[4].verdict, 'SKIP');

  // debugCase switches remembered CPH input to case 102 and launches debug!
  await c.onPanelMessage({ type: 'debugCase', caseId: 102 });
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].stdinText, '6\n');
  assert.equal(h.started[0].__cpvizInputLabel, 'CPH 样例 2');
  console.log('PASS runAll (AC/WA/TLE/RE/SKIP) and debugCase handoff');

  // OI freopen in source directory during Ctrl+F5 runOnly
  const oiDir = path.join(TEMP, 'oi-freopen');
  fs.mkdirSync(oiDir, { recursive: true });
  const oiSrc = path.join(oiDir, 'oi.cpp');
  fs.writeFileSync(path.join(oiDir, 'task.in'), '123\n');
  fs.writeFileSync(oiSrc, [
    '#include <cstdio>',
    'int main(){',
    '  freopen("task.in", "r", stdin);',
    '  int v = 0; scanf("%d", &v);',
    '  printf("%d\\n", v + 1);',
    '}',
  ].join('\n'));
  const ho = create(oiSrc, { 'compiler.path': process.env.CXX || 'g++', 'build.dir': path.join(oiDir, 'build') });
  await ho.controller.inputs.remember(oiSrc, { kind: 'none' });
  await ho.controller.runOnly();
  assert.equal(ho.controller.stdout.trim(), '124', 'Ctrl+F5 must run with source directory cwd so OI freopen works');
  console.log('PASS Ctrl+F5 supports OI freopen in source directory');
}

(async () => {
  await testPureHelpers();
  testSubscripts();
  testTraceStore();
  await testBuildCachePchAndDiagnostics();
  await testControllerWireContracts();
  await testRunAllDebugCaseAndFreopen();
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});

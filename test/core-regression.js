// Real DAP + GCC/GDB regressions. Run after npm run build; override CXX/GDB if needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('./dap-client');

const ROOT = path.resolve(__dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-core-regression-'));
const COMPILER = process.env.CXX || 'g++';
const GDB = process.env.GDB || 'gdb';
const active = new Set();

async function request(c, command, args = {}) {
  let timer;
  try {
    return await Promise.race([
      c.req(command, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DAP ${command} timed out`)), 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function launch(sourceFile, extra = {}) {
  const c = new Client(process.execPath, [path.join(ROOT, 'dist/standalone.js')], process.env);
  active.add(c);
  assert.equal((await request(c, 'initialize', {
    adapterID: 'cpviz', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true,
  })).success, true);
  const response = await request(c, 'launch', {
    sourceFile, compilerPath: COMPILER, compilerFlags: ['-std=c++17', '-g', '-O0'],
    gdbPath: GDB, pythonScript: path.join(ROOT, 'gdb/cpviz.py'),
    buildRoot: path.join(TEMP, 'build'), ...extra,
  });
  assert.equal(response.success, true, response.message);
  await c.waitEvent('initialized');
  return c;
}

async function close(c) {
  if (!active.delete(c)) return;
  try { await request(c, 'disconnect'); } finally {
    c.p.stdin.end();
    // stopAll allows GDB 800 ms to exit after its stdin closes.
    await new Promise(resolve => setTimeout(resolve, 900));
    c.p.kill();
  }
}

async function complete(c) {
  assert.equal((await request(c, 'configurationDone')).success, true);
  await c.waitEvent('stopped');
  assert.equal((await request(c, 'continue', { threadId: 1 })).success, true);
  await c.waitEvent('terminated');
  return c.events.filter(e => e.event === 'output' && e.body.category === 'stdout')
    .map(e => e.body.output).join('');
}

async function headerChanges() {
  const source = path.join(TEMP, 'header_main.cpp');
  const header = path.join(TEMP, 'value.hpp');
  fs.writeFileSync(source, '#include <cstdio>\n#include "value.hpp"\nint main() { printf("VALUE=%d\\n", VALUE); }\n');
  fs.writeFileSync(header, '#define VALUE 1\n');
  let c = await launch(source);
  assert.match(await complete(c), /VALUE=1/);
  await close(c);

  fs.writeFileSync(header, '#define VALUE 2\n');
  c = await launch(source);
  const build = c.events.find(e => e.event === 'cpviz/build').body;
  assert.equal(build.skipped, false, 'a changed included header must rebuild the program');
  assert.match(await complete(c), /VALUE=2/);
  await close(c);
  console.log('ok: changing only an included header runs the new program');
}

async function unresolvedBreakpoint() {
  const source = path.join(TEMP, 'pending.cpp');
  fs.writeFileSync(source, 'int main() {\n  return 0;\n}\n');
  const c = await launch(source);
  const response = await request(c, 'setBreakpoints', {
    source: { path: path.join(TEMP, 'previous_problem.cpp') }, breakpoints: [{ line: 2 }],
  });
  assert.equal(response.success, true);
  assert.equal(response.body.breakpoints[0].verified, false);
  assert.ok(response.body.breakpoints[0].message);
  await request(c, 'configurationDone');
  await c.waitEvent('stopped');
  const stack = await request(c, 'stackTrace', { threadId: 1, startFrame: 0, levels: 1 });
  assert.equal(stack.body.stackFrames[0].name, 'main');
  await close(c);
  console.log('ok: an unresolved breakpoint is unverified and does not suppress the main stop');
}

async function stackPagination() {
  const source = path.join(TEMP, 'stack_main.cpp');
  fs.writeFileSync(source, 'int main() {\n  return 0;\n}\n');
  const c = await launch(source);
  await request(c, 'configurationDone');
  await c.waitEvent('stopped');
  const threads = await request(c, 'threads');
  assert.ok(threads.body.threads.length > 0);
  const mark = c.events.length;
  for (const { id } of threads.body.threads) {
    const response = await request(c, 'stackTrace', { threadId: id });
    assert.equal(response.success, true, response.message);
    const { stackFrames, totalFrames } = response.body;
    assert.ok(Number.isInteger(totalFrames) && totalFrames >= 0);
    assert.equal(stackFrames.length, Math.min(totalFrames, 50));
    for (const startFrame of [totalFrames, totalFrames + 10]) {
      const page = await request(c, 'stackTrace', { threadId: id, startFrame, levels: 20 });
      assert.equal(page.success, true, page.message);
      assert.deepEqual(page.body.stackFrames, []);
      assert.equal(page.body.totalFrames, totalFrames, 'an empty page must retain the true depth');
    }
  }
  const errors = c.events.slice(mark).filter(e => e.event === 'output' && /读取调用栈失败/.test(e.body.output));
  assert.deepEqual(errors, [], 'normal stack pagination must not log a debugger error');
  const errorMark = c.events.length;
  const missingThread = Math.max(...threads.body.threads.map(t => t.id)) + 100000;
  await request(c, 'stackTrace', { threadId: missingThread });
  assert.ok(c.events.slice(errorMark).some(e => e.event === 'output' && /读取调用栈失败/.test(e.body.output)),
    'a genuinely invalid thread must still report the GDB error');
  await close(c);
  console.log(`ok: default and empty stack pages for all ${threads.body.threads.length} actual threads`);
}

async function scopedAssignment(extension) {
  const source = path.join(TEMP, `shadow.${extension}`);
  fs.writeFileSync(source, [
    'int value = 10;',
    'static int file_value = 30;',
    'int main() {',
    '  int value = 20;',
    '  int file_value = 50;',
    '  int local_only = 60;',
    '  return value + file_value + local_only;',
    '}', '',
  ].join('\n'));
  const c = await launch(source);
  const bp = await request(c, 'setBreakpoints', {
    source: { path: source }, breakpoints: [{ line: 7 }],
  });
  assert.equal(bp.body.breakpoints[0].verified, true);
  await request(c, 'configurationDone');
  await c.waitEvent('stopped');
  const stack = await request(c, 'stackTrace', { threadId: 1, startFrame: 0, levels: 1 });
  assert.equal(stack.body.stackFrames[0].line, 7);
  const scopes = await request(c, 'scopes', { frameId: stack.body.stackFrames[0].id });
  const local = scopes.body.scopes[0].variablesReference;
  const global = scopes.body.scopes[1].variablesReference;
  const values = async ref => {
    const response = await request(c, 'variables', { variablesReference: ref });
    assert.equal(response.success, true);
    return Object.fromEntries(response.body.variables.map(v => [v.name, v.value]));
  };
  const assign = (ref, name, value) => request(c, 'setVariable', { variablesReference: ref, name, value });

  assert.equal((await values(global)).value, '10');
  assert.equal((await values(local)).value, '20');
  let response = await assign(global, 'value', '99');
  assert.equal(response.success, true, response.message);
  assert.equal(response.body.value, '99');
  assert.equal((await values(global)).value, '99');
  assert.equal((await values(local)).value, '20');

  response = await assign(global, 'file_value', '77');
  assert.equal(response.success, true, response.message);
  assert.equal((await values(global)).file_value, '77');
  assert.equal((await values(local)).file_value, '50');

  response = await assign(local, 'value', '21');
  assert.equal(response.success, true, response.message);
  assert.equal((await values(local)).value, '21');
  assert.equal((await values(global)).value, '99');

  response = await assign(global, 'local_only', '123');
  assert.equal(response.success, false, 'a missing global must not fall back to the local');
  assert.equal((await values(local)).local_only, '60');
  await close(c);
  console.log(`ok: ${extension} edits distinguish globals, static globals, locals, and missing scoped names`);
}

(async () => {
  if (process.argv.includes('--stack-only')) {
    await stackPagination();
    return;
  }
  await headerChanges();
  await unresolvedBreakpoint();
  await stackPagination();
  await scopedAssignment('cpp');
  await scopedAssignment('c');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  for (const c of active) {
    try { await close(c); } catch { c.p.kill(); }
  }
  console.log(`Reproduction files: ${TEMP}`);
});

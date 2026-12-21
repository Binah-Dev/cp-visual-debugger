/* Browser regressions for the production panel.js, panel.css and restrictive CSP. */
(async () => {
  const $ = s => document.querySelector(s);
  const all = s => [...document.querySelectorAll(s)];
  const send = data => window.dispatchEvent(new MessageEvent('message', { data }));
  const tick = () => new Promise(resolve => setTimeout(resolve, 30));
  const checks = [];
  const check = (name, value) => {
    checks.push({ name, passed: !!value });
    if (!value) throw new Error(name);
  };
  const array = (scope, name, size, start = 0, count = 3) => ({
    scope, name, kind: 'array', type: `int[${size}]`, size,
    view: { start, items: Array.from({ length: Math.min(count, size - start) }, (_, i) => [String(start + i), start + i]) },
  });
  const fixture = value => ({
    type: 'live', pageSize: 3, frame: { func: 'main', line: 8 }, pointers: {}, vars: [
      { name: 'n', scope: 'local', kind: 'scalar', type: 'int', value: '3' },
      { name: 'n', scope: 'global', kind: 'scalar', type: 'int', value: '8' },
      array('local', 'a', 15), array('global', 'a', 8),
      { name: 'm', scope: 'local', kind: 'map', type: 'map<string,int>', size: 1, view: { start: 0, entries: [['one', value]] } },
      { name: 'dp', scope: 'global', kind: 'array', type: 'int[2][2]', size: 2, shape: 'grid', viewShape: 'grid', view: { row: 0, col: 0, rows: 2, cells: [[['1', 1], ['2', 2]], [['3', 3], ['4', 4]]] } },
      { name: 'pq', scope: 'global', kind: 'heap', type: 'priority_queue<int>', size: 20, view: { start: 0, items: [['20', 20], ['19', 19], ['18', 18]] } },
    ],
  });
  const next = key => $(`[data-page="${key}"][data-dir="1"]`);
  const lastPage = () => window.__sent.filter(m => m.type === 'page').at(-1);
  const scopeOf = selector => $(selector).closest('.scope-group').dataset.collapse;
  const rgba = selector => getComputedStyle($(selector)).backgroundColor;
  const trace = { steps: 2, lines: [8, 9], fns: ['main'], fnIdx: [0, 0], depth: [0, 0] };
  try {
    send(fixture('1'));
    send(fixture('2'));
    await tick();
    check('same-name local and global arrays stay in distinct scope groups',
      scopeOf('[data-card="local:a"]') === 'scope:local' && scopeOf('[data-card="global:a"]') === 'scope:global');
    check('STL objects have their own subgroup inside their scope',
      $('[data-card="local:m"]').closest('.value-group').dataset.collapse === 'local:stl');
    check('native arrays have their own subgroup inside their scope',
      $('[data-card="global:a"]').closest('.value-group').dataset.collapse === 'global:arrays');
    check('same-name scalars retain different values in both scopes',
      $('[data-collapse="scope:local"] .sc .v').textContent === '3' && $('[data-collapse="scope:global"] .sc .v').textContent === '8');
    check('page size 3 does not disable next for 8 items', !next('global:a').disabled);
    next('local:a').click();
    check('next page follows configured size 3', lastPage().start === 3);
    send({ type: 'window', key: 'local:a', pageSize: 3, view: array('local', 'a', 15, 12).view });
    $('[data-page="local:a"][data-dir="-1"]').click();
    check('previous page from last page uses configured size', lastPage().start === 9);
    send({ type: 'window', key: 'local:a', pageSize: 3, view: array('local', 'a', 15, 14, 1).view });
    $('[data-page="local:a"][data-dir="-1"]').click();
    check('short last page does not shrink backward stride', lastPage().start === 11);
    send(fixture('1')); send(fixture('2'));
    check('map changed value receives visible CSS highlight under CSP', rgba('.kv td.v.ch') !== 'rgba(0, 0, 0, 0)');
    check('grid heatmap colors render under CSP', rgba('.grid td') !== 'rgba(0, 0, 0, 0)');
    check('grid heatmap represents relative values with different colors', rgba('.grid tr:nth-child(2) td:first-of-type') !== rgba('.grid tr:nth-child(3) td:last-child'));
    check('heap first page includes its real root', $('[data-card="global:pq"] .h-n.top text').textContent === '20');
    send({ type: 'window', key: 'global:pq', pageSize: 3, view: { start: 10, items: [['10', 10], ['9', 9], ['8', 8]] } });
    check('heap later page does not fabricate a new root or parent relationships', !$('[data-card="global:pq"] .heap'));
    check('heap later page explains how to return to the root', $('[data-card="global:pq"]').textContent.includes('回到下标 0'));
    $('[data-collapse="global:arrays"] > summary').click();
    await tick();
    send(fixture('2'));
    check('collapsed array subgroup survives live refresh', !$('[data-collapse="global:arrays"]').open);
    $('[data-collapse="global:arrays"] > summary').click();
    await tick();
    send({ type: 'trace', summary: trace, indent: [0] });
    send({ type: 'watches', items: [{ expr: 'n', marks: [[0, '3']] }] });
    send({ type: 'traceState', view: true, watchValues: ['3'], state: {
      step: 0, line: 8, fn: 'main', depth: 0, entry: false,
      locals: [{ name: 'n', value: '3', changed: false }], globals: [{ name: 'n', value: '8', changed: false }],
      arrays: [
        { base: 'a', scope: 'local', id: 'L:main:1:a', cells: [['[0]', '11', true]] },
        { base: 'a', scope: 'global', id: 'G:a', cells: [['[0]', '22', true]] },
        { base: 'legacy', cells: [['[0]', '33', false]] },
      ],
    } });
    check('trace local array stays in local scope', scopeOf('[data-trace-array="L:main:1:a"]') === 'scope:local');
    check('trace global array stays in global scope', scopeOf('[data-trace-array="G:a"]') === 'scope:global');
    check('legacy samples never guess a scope', scopeOf('[data-trace-array="unknown:legacy"]') === 'scope:unknown');
    check('timeline legend color is visible under CSP', rgba('.legend i') !== 'rgba(0, 0, 0, 0)');
    send({ type: 'stdout', text: 'old output', append: false });
    send({ type: 'reset' });
    check('reset removes prior trace, live variables, and stdout', $('#timeline').hidden && !$('.scope-group') && $('#stdout pre').textContent === '还没有输出');
    send({ type: 'status', text: '已暂停', phase: 'stopped', hasSession: true, hasTrace: false, source: 'main.cpp', sourceFile: 'C:/samples/main.cpp', input: 'main.in' });
    check('source and input are visible together', $('#source').textContent === 'main.cpp' && $('#b-input').textContent.includes('main.in'));
    send({ type: 'stdout', text: 'x'.repeat(1200000), append: false });
    send({ type: 'stdout', text: 'y'.repeat(1200000) + 'END', append: true });
    check('large appended stdout keeps only the same 200000-character tail as the host', $('#out-len').title.includes((200000).toLocaleString()) && !$('#out-len').title.includes((2400003).toLocaleString()));
    check('large stdout displays the latest output and labels the visible tail', $('#stdout pre').textContent.endsWith('END') && $('#stdout pre').textContent.length === 20001 && $('#out-len').textContent.includes('末'));
    send({ type: 'stdout', text: '', append: false });
    // Leave a useful visual fixture on screen after testing.
    send(fixture('1')); send(fixture('2'));
    await tick();
    check('no CSP violations', window.__cspViolations.length === 0);
    window.__panelRegression = { passed: true, checks, cspViolations: window.__cspViolations };
    document.title = `PASS ${checks.length}: CP-VIZ panel regression`;
    console.log(JSON.stringify(window.__panelRegression));
  } catch (error) {
    window.__panelRegression = { passed: false, checks, error: error.message, cspViolations: window.__cspViolations };
    document.title = 'FAIL: CP-VIZ panel regression';
    console.error(JSON.stringify(window.__panelRegression));
  }
})();

/* Browser regressions for the production panel.js, panel.css and restrictive CSP. */
(async () => {
  const $ = s => document.querySelector(s);
  const all = s => [...document.querySelectorAll(s)];
  const send = data => window.dispatchEvent(new MessageEvent('message', { data }));
  const tick = () => new Promise(resolve => setTimeout(resolve, 35));
  const checks = [];
  const check = (name, value) => {
    checks.push({ name, passed: !!value });
    if (!value) throw new Error(name);
  };
  const array = (scope, name, size, start = 0, count = 3) => ({
    scope, name, kind: 'array', type: `int[${size}]`, size,
    view: { start, items: Array.from({ length: Math.min(count, Math.max(0, size - start)) }, (_, i) => [String(start + i), start + i]) },
  });
  const fixture = (value, extra = {}) => ({
    type: 'live', pageSize: 3, frame: { func: 'main', line: 8 }, pointers: {}, vars: [
      { name: 'n', scope: 'local', kind: 'scalar', type: 'int', value: '3' },
      { name: 'n', scope: 'global', kind: 'scalar', type: 'int', value: '8' },
      array('local', 'a', 15), array('global', 'a', 8),
      { name: 'm', scope: 'local', kind: 'map', type: 'map<string,int>', size: 1, view: { start: 0, entries: [['one', value]] } },
      { name: 'dp', scope: 'global', kind: 'array', type: 'int[2][2]', size: 2, shape: 'grid', viewShape: 'grid', view: { row: 0, col: 0, rows: 2, rowLens: [2, 2], cells: [[['1', 1], ['2', 2]], [['3', 3], ['4', 4]]] } },
      { name: 'pq', scope: 'global', kind: 'heap', type: 'priority_queue<int>', size: 20, view: { start: 0, items: [['20', 20], ['19', 19], ['18', 18]] } },
    ],
    ...extra,
  });
  const next = key => $(`[data-page="${key}"][data-dir="1"]`);
  const lastPage = () => window.__sent.filter(m => m.type === 'page').at(-1);
  const scopeOf = selector => $(selector).closest('.scope-group').dataset.collapse;
  const rgba = selector => getComputedStyle($(selector)).backgroundColor;
  const trace = { steps: 2, lines: [8, 9], fns: ['main'], fnIdx: [0, 0], depth: [0, 0] };

  function emitResult(payload) {
    let pre = $('#__panel_result');
    if (!pre) {
      pre = document.createElement('pre');
      pre.id = '__panel_result';
      pre.hidden = true;
      document.body.appendChild(pre);
    }
    pre.textContent = JSON.stringify(payload);
  }

  try {
    // -------------------- Existing 24 baseline assertions --------------------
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
    check('grid heatmap represents relative values with different colors', rgba('.grid tbody tr:nth-child(1) td:first-of-type') !== rgba('.grid tbody tr:nth-child(2) td:last-child'));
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

    // -------------------- v0.2.0 New Regression Assertions --------------------
    // 1. stopSeq preserves diff highlights across window paging & same-stopSeq refreshes
    send({ type: 'reset' });
    send(fixture('1', { stopSeq: 1, frameKey: 'main#0' }));
    send(fixture('2', { stopSeq: 2, frameKey: 'main#0' }));
    check('v0.2 diff highlights map mutation on new stopSeq', !!$('[data-card="local:m"] .kv td.v.ch'));
    send({ type: 'window', key: 'local:a', pageSize: 3, view: array('local', 'a', 15, 3).view });
    check('v0.2 paging window preserves map diff highlight', !!$('[data-card="local:m"] .kv td.v.ch'));
    send(fixture('2', { stopSeq: 2, frameKey: 'main#0' }));
    check('v0.2 same stopSeq refresh preserves map diff highlight', !!$('[data-card="local:m"] .kv td.v.ch'));

    // 2. Direct trace recording shows index pointers from trace.pointers
    send({ type: 'reset' });
    send({ type: 'trace', summary: trace, indent: [0], pointers: { a: ['i'] } });
    send({ type: 'traceState', view: true, watchValues: [], state: {
      step: 0, line: 8, fn: 'main', depth: 0, entry: false,
      locals: [{ name: 'i', value: '0', changed: false }], globals: [],
      arrays: [{ base: 'a', scope: 'local', id: 'L:main:1:a', cells: [['[0]', '42', true]] }],
    } });
    check('v0.2 direct trace recording renders index pointers', $('[data-trace-array="L:main:1:a"] .cell .p').textContent.trim() === 'i');

    // 3. Rich visualizations: multi-graph unique markers, self-loop, 0-index, BFS tree, overlays, heap v2, grid v2, 1D tree, string char-grid, bitset, struct diff, scalar bin
    send({ type: 'reset' });
    const richStop1 = {
      type: 'live', stopSeq: 10, frameKey: 'solve#0', pageSize: 10, frame: { func: 'solve', line: 25 },
      pointers: { a: ['i'], s: ['i'], dp: ['i', 'j'], g: ['u', 'v'] },
      vars: [
        { name: 'n', scope: 'local', kind: 'scalar', type: 'int', value: '3', arg: true },
        { name: 'i', scope: 'local', kind: 'scalar', type: 'int', value: '1' },
        { name: 'j', scope: 'local', kind: 'scalar', type: 'int', value: '0' },
        { name: 'u', scope: 'local', kind: 'scalar', type: 'int', value: '0' },
        { name: 'v', scope: 'local', kind: 'scalar', type: 'int', value: '1' },
        { name: 'mask', scope: 'local', kind: 'scalar', type: 'int', value: '5' },
        { name: 'a', scope: 'local', kind: 'vector', type: 'vector<int>', size: 20, view: { start: 0, items: [['0', 0], ['10', 10], ['20', 20], ['30', 30]] } },
        { name: 'vec', scope: 'local', kind: 'vector', type: 'vector<int>', size: 2, view: { start: 0, items: [['10', 10], ['20', 20]] } },
        { name: 's', scope: 'local', kind: 'string', type: 'string', size: 3, view: { value: '"abc"', rawText: 'abc' } },
        { name: 'bs', scope: 'local', kind: 'bitset', type: 'bitset<8>', size: 8, view: { start: 0, onesCount: 2, setBits: [0, 2], bitsHex: '0x05', items: [['1',1],['0',0],['1',1],['0',0]] } },
        { name: 'pt', scope: 'local', kind: 'struct', type: 'Node', view: { fields: [['x', '1'], ['y', '2']] } },
        { name: 'cur', scope: 'local', kind: 'pointer', type: 'Node*', value: '0x1234', ptrAddr: '0x1234', ptrNull: false, view: { fields: [['val', '7'], ['next', '0x0']] } },
        { name: 'minpq', scope: 'local', kind: 'heap', heapOrder: 'min', type: 'priority_queue<pair<int,int>, greater<pair<int,int>>>', size: 15, view: { start: 0, items: Array.from({ length: 15 }, (_, k) => [`(${k * 10}, ${k})`, null]) } },
        { name: 'dp', scope: 'global', kind: 'array', type: 'int[2][3]', size: 2, shape: 'grid', viewShape: 'grid', view: { row: 0, col: 0, rows: 2, rowLens: [3, 2], cells: [[['-5', -5], ['0', 0], ['∞', 1061109567, '0x3f3f3f3f']], [['7', 7], ['12', 12]]] } },
        { name: 'dist', scope: 'global', kind: 'vector', type: 'vector<int>', size: 10, view: { start: 0, items: [['0', 0], ['5', 5]] } },
        { name: 'g', scope: 'global', kind: 'vector', type: 'vector<vector<pair<int,int>>>', size: 3, shape: 'grid', shape2: 'adj', viewShape: 'adj', view: { kind: 'adj', start: 0, rows: [[[0, '9'], [1, '4']], [[0, '2'], [2, '7']], []] } },
        { name: 'rg', scope: 'global', kind: 'vector', type: 'vector<vector<int>>', size: 3, shape: 'grid', shape2: 'adj', viewShape: 'adj', view: { kind: 'adj', start: 0, rows: [[[1]], [[2]], []] } },
      ],
    };
    const richStop2 = JSON.parse(JSON.stringify(richStop1));
    richStop2.stopSeq = 11;
    richStop2.vars.find(x => x.name === 'i').value = '15'; // off-page pointer for `a`!
    richStop2.vars.find(x => x.name === 'pt').view.fields[1][1] = '99'; // struct field changed
    richStop2.vars.find(x => x.name === 'minpq').view.items[0][0] = '(1, 0)'; // heap root changed
    richStop2.vars.find(x => x.name === 'vec').size = 3;
    richStop2.vars.find(x => x.name === 'vec').view.items.push(['30', 30]);

    send(richStop1);
    check('v0.2 2D DP grid renders (i,j) pointer crosshair on active cell',
      !!$('[data-card="global:dp"] th.ptr-h') && $('[data-card="global:dp"] td.ptr-cell').textContent === '7');
    send(richStop2);
    await tick();
    check('v0.2 expandable struct pointer renders fields card', !!$('[data-card="local:cur"] .kv') && $('[data-card="local:cur"]').textContent.includes('0x1234'));
    check('v0.2 vector push_back highlights newly appended element', $('[data-card="local:vec"] .cell:last-child').classList.contains('ch') && $('[data-card="local:vec"] .cell:last-child .v').title.includes('本步新增'));

    // Multi-graph marker uniqueness + self-loop + 0-indexed + copy fix
    const markerIds = all('svg.graph marker').map(m => m.id);
    check('v0.2 multiple graphs emit unique SVG marker IDs', markerIds.length === 4 && new Set(markerIds).size === 4);
    check('v0.2 graph self-loop renders curved path & updated copy', !!$('[data-card="global:g"] svg.graph path.g-e') && $('[data-card="global:g"] .meta').textContent.includes('当前 u→v 边高亮') && $('[data-card="global:g"] .meta').textContent.includes('0-indexed'));

    // Graph BFS Tree layout toggle
    $('[data-glayout="global:g"]').click();
    check('v0.2 graph switches to BFS layered tree layout', $('[data-card="global:g"] .meta').textContent.includes('分层树'));

    // Graph Node Overlay picker -> overlayFetch -> overlayData
    const ovSel = $('[data-goverlay="global:g"]');
    ovSel.value = 'global:dist';
    ovSel.dispatchEvent(new Event('change', { bubbles: true }));
    const ovReq = window.__sent.filter(m => m.type === 'overlayFetch').at(-1);
    check('v0.2 graph overlay triggers overlayFetch when window does not cover all nodes', ovReq && ovReq.key === 'global:dist' && ovReq.count >= 16);
    send({ type: 'overlayData', key: 'global:dist', stopSeq: 11, start: 0, items: [['0', 0], ['5', 5], ['∞', 1061109567, 'INF']] });
    const ovLabels = all('[data-card="global:g"] .ov-lbl').map(el => el.textContent);
    check('v0.2 graph overlay renders dist badges on nodes', ovLabels.includes('5') && ovLabels.includes('∞'));

    // Heap v2 dynamic width + min-heap badge + diff highlight
    check('v0.2 heap displays min-heap badge & dynamic width without clipping',
      $('[data-card="local:minpq"] .badge').textContent === '小根堆' &&
      Number($('[data-card="local:minpq"] svg.heap').getAttribute('width')) > 360 &&
      !!$('[data-card="local:minpq"] .h-n.ch'));

    // 2D DP Grid v2: diverging neg/pos, INF class, jagged row padding, transpose, clamped disabled arrows
    check('v0.2 grid has diverging neg/pos heatmap, inf class, jagged padding & disabled boundaries',
      !!$('[data-card="global:dp"] td[data-heat-neg]') &&
      !!$('[data-card="global:dp"] td[data-heat-pos]') &&
      !!$('[data-card="global:dp"] td.inf') &&
      !!$('[data-card="global:dp"] td.pad') &&
      $('[data-gpage="global:dp"][data-dr="-10"]').disabled &&
      $('[data-gpage="global:dp"][data-dr="10"]').disabled);
    $('[data-gtrans="global:dp"]').click();
    check('v0.2 grid transpose swaps rows and columns', $('[data-card="global:dp"] .meta').textContent.includes('已转置') && all('[data-card="global:dp"] tbody tr').length === 3);

    // Off-page pointer jump badge + 1D Tree toggle
    const offPtrBtn = $('[data-card="local:a"] .off-ptr');
    check('v0.2 off-page pointer badge renders for i=15', offPtrBtn && offPtrBtn.textContent.includes('i=15'));
    offPtrBtn.click();
    check('v0.2 clicking off-page pointer jumps page near target', lastPage().key === 'local:a' && lastPage().start > 0);
    $('[data-tree1d="local:a"]').click();
    check('v0.2 1D array 树(1-idx) renders binary tree SVG with [1] index', !!$('[data-card="local:a"] svg.tree') && $('[data-card="local:a"] .h-idx').textContent === '[1]');

    // String char-grid toggle
    $('[data-chargrid="local:s"]').click();
    check('v0.2 string char-grid renders indexed characters from rawText', all('[data-card="local:s"] .char-cell').length === 3 && $('[data-card="local:s"] .char-cell .v').textContent === 'a');

    // Bitset compact strip + struct diff + scalar 0b binary toggle
    check('v0.2 bitset renders popcount summary & bit strip', $('[data-card="local:bs"] .bit-summary').textContent.includes('popcount: 2') && all('[data-card="local:bs"] .bit.b1').length === 2);
    check('v0.2 struct fieldsView highlights changed field with old->new tooltip', !!$('[data-card="local:pt"] td.v.ch') && $('[data-card="local:pt"] td.v.ch').title.includes('2 → 99'));
    $('[data-all-bin]').click();
    check('v0.2 scalar 0b toggle displays binary & popcount', $('[data-bin-toggle="local:mask"] .bin-v').textContent.includes('0b101 (pop=2)'));
    $('[data-all-bin]').click(); // toggle back

    // 4. openLine, popout, runAllResult + debugCase + shrunk/empty bounds safety
    $('#vars [data-open-line]').click();
    check('v0.2 clickable live line badge sends openLine', window.__sent.some(m => m.type === 'openLine' && m.line === 25));
    send({ type: 'window', key: 'global:dp', view: { kind: 'grid', row: 20, col: 0, rows: 2, rowLens: [], cells: [] } });
    check('v0.2 empty grid window never prints inverted 20-19 range', !$('[data-card="global:dp"]').textContent.includes('20–19') && !$('[data-card="global:dp"]').textContent.includes('0–-1'));
    send({ type: 'window', key: 'local:a', view: { start: 30, items: [] } });
    check('v0.2 shrunk/out-of-range list never prints inverted range', !$('[data-card="local:a"]').textContent.includes('30..29') && $('[data-card="local:a"]').textContent.includes('回到下标 0'));
    $('#b-popout').click();
    check('v0.2 popout button sends popout message', window.__sent.some(m => m.type === 'popout'));
    send({ type: 'status', text: '已暂停', phase: 'stopped', hasSession: true, hasTrace: false, isTab: true });
    check('v0.2 popout button hides in editor-tab mode', $('#b-popout').hidden === true);
    $('#b-runall').click();
    check('v0.2 runAll button sends runAll message', window.__sent.some(m => m.type === 'runAll'));
    send({
      type: 'runAllResult', source: 'main.cpp', running: false, compileMs: 142, flags: '-O2',
      cases: [
        { id: 1, idx: 1, verdict: 'AC', ms: 8 },
        { id: 2, idx: 2, verdict: 'WA', ms: 12, diffLine: 1, diffActual: '41', diffExpected: '42' },
      ],
    });
    check('v0.2 runAllResult renders verdicts and auto-selects WA diff', !$('#runall').hidden && $('#runall').textContent.includes('1/2 AC') && $('#runall .ra-diff').textContent.includes('42'));
    $('[data-debug-case="2"]').click();
    check('v0.2 clicking 调试 on batch case sends debugCase', window.__sent.some(m => m.type === 'debugCase' && m.caseId === 2));

    // 5. Timeline v2 zoom + watch jump + keyboard-accessible step links + query autocomplete/draft
    const bigTrace = { steps: 200, lines: Array.from({ length: 200 }, (_, i) => 10 + (i % 5)), fns: ['main', 'dfs'], fnIdx: Array.from({ length: 200 }, (_, i) => i % 2), depth: Array(200).fill(1) };
    send({ type: 'trace', summary: bigTrace, indent: Array(20).fill(1) });
    send({ type: 'watches', items: [{ expr: 'ans', marks: [[10, '1'], [50, '2'], [120, '3']] }] });
    $('#tl-zin').click();
    check('v0.2 timeline zoom-in narrows visible window', !$('#tl-zrst').hidden && !$('#tl-zinfo').hidden);
    $('#tl-zrst').click();
    check('v0.2 timeline zoom reset restores full window', $('#tl-zrst').hidden);
    $('[data-wnext="0"]').click();
    check('v0.2 watch next-change jumps to next mark', window.__sent.filter(m => m.type === 'seek').at(-1).step === 10);
    $('#tl-where [data-open-line]').click();
    check('v0.2 timeline clickable line badge sends openLine', window.__sent.filter(m => m.type === 'openLine').at(-1).line === 10);

    send({ type: 'log', entry: { type: 'out', text: 'changes ans', steps: [10, 50] } });
    check('v0.2 log step links are keyboard-focusable buttons', !!$('#log button.step-link[data-seek="10"]'));

    const q = $('#q');
    q.value = 'mi';
    q.setSelectionRange(2, 2);
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    check('v0.2 query bar Tab autocompletes variable/command', q.value === 'min(' || q.value === 'minpq');
    q.value = 'help';
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    q.value = 'draft_expr';
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    check('v0.2 ArrowUp loads history', q.value === 'help');
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    check('v0.2 ArrowDown restores unsent draft', q.value === 'draft_expr');

    // Leave a clean visual fixture and verify 0 CSP violations
    send({ type: 'reset' });
    send(fixture('1')); send(fixture('2'));
    await tick();
    check('no CSP violations', window.__cspViolations.length === 0);
    window.__panelRegression = { passed: true, checks, cspViolations: window.__cspViolations };
    document.title = `PASS ${checks.length}: CP-VIZ panel regression`;
    emitResult(window.__panelRegression);
    console.log(JSON.stringify(window.__panelRegression));
  } catch (error) {
    window.__panelRegression = { passed: false, checks, error: error.message, cspViolations: window.__cspViolations };
    document.title = 'FAIL: CP-VIZ panel regression';
    emitResult(window.__panelRegression);
    console.error(JSON.stringify(window.__panelRegression));
  }
})();

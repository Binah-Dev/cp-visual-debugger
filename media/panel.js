// CP-VIZ 面板：变量可视化、执行时间线、查询栏
(function () {
  'use strict';
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: m => window.__sent && window.__sent.push(m), getState: () => null, setState: () => {} };
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const send = m => vscode.postMessage(m);
  const STDOUT_KEEP = 200000, STDOUT_DISPLAY = 20000;

  const S = {
    status: '', phase: 'idle', hasSession: false, hasTrace: false, input: '', source: '', sourceFile: '', pageSize: 10,
    live: null, prevLive: new Map(), trace: null, indent: [], cursor: -1, traceState: null, viewTrace: false,
    watches: [], watchValues: [], log: [], stdout: '',
  };

  document.getElementById('app').innerHTML = `
  <header class="bar">
    <span class="status" id="status"></span>
    <span class="source" id="source" hidden></span>
    <button class="primary" id="b-debug">▶ 编译并调试</button>
    <button id="b-record">● 录制轨迹</button>
    <button id="b-input"></button>
  </header>
  <section id="timeline" hidden>
    <div class="tl-head">
      <span>执行时间线</span><b id="tl-pos"></b><span id="tl-where"></span>
      <button id="tl-prev" title="查看轨迹上一步" aria-label="轨迹上一步">◀</button><button id="tl-next" title="查看轨迹下一步" aria-label="轨迹下一步">▶</button>
      <span class="grow"></span>
      <button id="tl-live" title="查看调试器当前停下的位置">回到实时</button>
      <button id="tl-replay" class="primary" title="按录制时的输入重新运行到此步，再查询完整变量或继续单步">重放到此步</button>
    </div>
    <div class="tl-body"><div class="tl-labels" id="tl-labels"></div><canvas id="tl-canvas" tabindex="0" aria-label="执行时间线，左右方向键查看历史步骤" title="点击或拖动选步；← / → 逐步回看，Home / End 到首尾"></canvas></div>
    <div class="legend" id="tl-legend"></div>
  </section>
  <div class="main">
    <section id="vars"></section>
    <aside id="side">
      <div class="side-sec" id="stdout"><div class="h"><span>标准输出</span><span id="out-len"></span></div><pre class="em">还没有输出</pre></div>
      <div class="side-sec query-heading"><div class="h"><span>查询</span><span>help 查看示例</span></div></div>
      <div id="log" aria-live="polite"></div>
      <div class="chips" id="chips"></div>
      <div class="qin"><span>›</span><input id="q" placeholder="输入表达式或 help" title="Enter 提交，↑ / ↓ 查看输入历史。暂停时可查 a[0..9]；录制后可用 goto、changes、watch。" autocomplete="off" spellcheck="false" aria-label="查询变量或执行轨迹"></div>
    </aside>
  </div>
  <div class="tip" id="tip" hidden></div>`;

  // ---------------------------------------------------------------- 顶栏
  function renderBar() {
    $('#status').innerHTML = esc(S.status);
    $('#status').title = S.status;
    $('#source').textContent = S.source;
    $('#source').title = S.sourceFile;
    $('#source').hidden = !S.source;
    $('#b-input').textContent = '输入: ' + (S.input || '自动识别');
    $('#b-input').title = /^CPH 样例 \d+$/.test(S.input)
      ? `${S.input}；点击切换。下次启动读取 CPH 最新内容，重放沿用录制时的输入。`
      : '选择标准输入：CPH 样例、文件或剪贴板。首次优先使用 CPH，手动选择会记住。';
    $('#b-debug').title = S.hasSession
      ? '保存、编译并重新启动调试；继续当前程序请用调试工具栏的「继续」。'
      : '保存并编译当前 C/C++ 文件，然后启动调试。';
    $('#b-record').textContent = S.phase === 'recording' ? '● 录制中…' : '● 录制轨迹';
    $('#b-record').disabled = S.phase === 'recording';
    $('#b-record').title = S.phase === 'recording'
      ? '正在逐行录制；程序结束或达到限制后生成时间线。'
      : '保存并重新编译，用当前输入从头录制；结束后可回看时间线。';
  }
  $('#b-debug').onclick = () => send({ type: 'debug' });
  $('#b-record').onclick = () => send({ type: 'record' });
  $('#b-input').onclick = () => send({ type: 'pickInput' });

  // ---------------------------------------------------------------- 变量（实时）
  const isInf = c => c && c[2];
  function cellHTML(idx, c, key, ptrs, dim) {
    const s = c[0];
    const ch = S.prevLive.size && S.prevLive.has(key) && S.prevLive.get(key) !== s;
    const isStr = /^"/.test(s);
    return `<div class="cell${ch ? ' ch' : ''}${dim ? ' dim' : ''}"><span class="i">${idx}</span><span class="v${isStr ? ' s' : ''}"${isInf(c) ? ` title="${esc(c[2])}"` : ''}>${esc(s)}</span><span class="p">${esc(ptrs.join(' '))}</span></div>`;
  }

  function scalarValues() {
    const m = new Map();
    if (!S.live) return m;
    for (const v of S.live.vars) if (v.kind === 'scalar' && !m.has(v.name)) {
      const n = Number(v.value);
      if (Number.isFinite(n)) m.set(v.name, n);
    }
    return m;
  }

  function nForDim() {
    if (!S.live) return null;
    const v = S.live.vars.find(x => x.name === 'n' && x.kind === 'scalar');
    const n = v ? Number(v.value) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function ptrsFor(name, scal) {
    const list = (S.live && S.live.pointers && S.live.pointers[name]) || [];
    const out = new Map();
    for (const p of list) if (scal.has(p)) { const k = scal.get(p); (out.get(k) || out.set(k, []).get(k)).push(p); }
    return out;
  }

  function listView(v, key, scal) {
    const view = v.view; if (!view || !view.items) return '<div class="meta">（没有内容）</div>';
    if (!view.items.length) return `<div class="meta">空${v.kind === 'heap' || v.kind === 'stack' || v.kind === 'queue' ? '（size=0）' : ''}</div>`;
    const ptr = ptrsFor(v.name, scal);
    const n = nForDim();
    const big = v.kind === 'array' && v.size && n && v.size > n * 2;
    let h = '<div class="cells">';
    view.items.forEach((c, i) => {
      const idx = view.start + i;
      h += cellHTML(idx, c, key + '#' + idx, ptr.get(idx) || [], big && (idx > n));
    });
    h += '</div>';
    if (v.kind === 'heap' && view.items.length) {
      if (!view.start) h += heapSVG(view.items.map(c => c[0]));
      else h += '<div class="meta">当前页按堆数组下标显示；回到下标 0 可查看堆顶树形图。</div>';
    }
    if (v.kind === 'stack') h += '<div class="meta">右端是栈顶</div>';
    if (v.kind === 'queue') h += '<div class="meta">左端是队头（front），右端是队尾</div>';
    return h;
  }

  function heapSVG(items) {
    const W = 360; let lines = '', nodes = '', maxL = 0;
    const at = i => { const l = Math.floor(Math.log2(i + 1)), p = i - (2 ** l - 1); maxL = Math.max(maxL, l); return [(p + .5) / 2 ** l * W, 16 + l * 42]; };
    items.slice(0, 31).forEach((_, i) => { if (i) { const [x, y] = at(i), [px, py] = at((i - 1) >> 1); lines += `<line class="h-l" x1="${px}" y1="${py + 11}" x2="${x}" y2="${y - 11}"/>`; } });
    items.slice(0, 31).forEach((t, i) => { const [x, y] = at(i); const w = Math.min(70, 14 + t.length * 7); nodes += `<g class="h-n${i ? '' : ' top'}"><rect x="${x - w / 2}" y="${y - 11}" width="${w}" height="22" rx="4"/><text x="${x}" y="${y}">${esc(t)}</text></g>`; });
    return `<svg class="heap" viewBox="0 0 ${W} ${16 + maxL * 42 + 16}" role="img" aria-label="堆的树形结构">${lines}${nodes}</svg>`;
  }

  function mapView(v, key) {
    const view = v.view; if (!view || !view.entries) return '';
    if (!view.entries.length) return '<div class="meta">空</div>';
    let h = '<table class="kv"><tr><th>键</th><th>值</th></tr>';
    for (const [k, val] of view.entries) {
      const kk = key + '#' + k;
      const ch = S.prevLive.size && S.prevLive.has(kk) && S.prevLive.get(kk) !== val;
      h += `<tr><td class="k">${esc(k)}</td><td class="v${ch ? ' ch' : ''}">${esc(val)}</td></tr>`;
    }
    return h + '</table>';
  }

  function gridView(v, key) {
    const g = v.view; if (!g || !g.cells) return '';
    let lo = Infinity, hi = -Infinity;
    for (const row of g.cells) for (const c of row) if (typeof c[1] === 'number' && !c[2]) { lo = Math.min(lo, c[1]); hi = Math.max(hi, c[1]); }
    const maxCols = Math.max(0, ...g.cells.map(r => r.length));
    let h = '<table class="grid"><tr><th></th>';
    for (let j = 0; j < maxCols; j++) h += `<th>${g.col + j}</th>`;
    h += '</tr>';
    g.cells.forEach((row, i) => {
      h += `<tr><th>${g.row + i}</th>`;
      row.forEach((c, j) => {
        const kk = `${key}#${g.row + i},${g.col + j}`;
        const ch = S.prevLive.size && S.prevLive.has(kk) && S.prevLive.get(kk) !== c[0];
        let bg = '';
        if (typeof c[1] === 'number' && !c[2] && hi > lo) {
          const t = (c[1] - lo) / (hi - lo);
          bg = ` data-heat="${(0.08 + t * 0.5).toFixed(2)}"`;
        }
        h += `<td${ch ? ' class="ch"' : ''}${bg}${c[2] ? ` title="${esc(c[2])}"` : ''}>${esc(c[0])}</td>`;
      });
      h += '</tr>';
    });
    h += '</table>';
    h += `<div class="meta">显示第 ${g.row}–${g.row + g.cells.length - 1} 行、第 ${g.col}–${g.col + maxCols - 1} 列；共 ${g.rows ?? '?'} 行。颜色越深数值越大。</div>`;
    return h;
  }

  function graphView(v, scal) {
    const g = v.view; if (!g || !g.rows) return '';
    const n = nForDim();
    const nodes = new Set();
    g.rows.forEach((es, i) => { const u = g.start + i; if (es.length) nodes.add(u); for (const e of es) nodes.add(e[0]); });
    if (n) for (let i = 1; i <= Math.min(n, 40); i++) nodes.add(i);
    const list = [...nodes].filter(x => x >= 0).sort((a, b) => a - b).slice(0, 40);
    if (!list.length) return '<div class="meta">还没有边</div>';
    const W = 420, H = list.length <= 8 ? 220 : 320, R = Math.min(W, H) / 2 - 26;
    const pos = new Map();
    list.forEach((u, i) => { const a = -Math.PI / 2 + i / list.length * Math.PI * 2; pos.set(u, [W / 2 + R * Math.cos(a), H / 2 + R * Math.sin(a)]); });
    const ptr = ptrsFor(v.name, scal);
    const uVal = scal.get('u'), vVal = scal.get('v');
    let E = '', L = '', N = '';
    g.rows.forEach((es, i) => {
      const u = g.start + i;
      if (!pos.has(u)) return;
      for (const e of es) {
        if (!pos.has(e[0])) continue;
        const [x1, y1] = pos.get(u), [x2, y2] = pos.get(e[0]);
        const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
        const on = u === uVal && e[0] === vVal;
        E += `<line class="g-e${on ? ' on' : ''}" x1="${x1 + ux * 14}" y1="${y1 + uy * 14}" x2="${x2 - ux * 17}" y2="${y2 - uy * 17}" marker-end="url(#ah${on ? '2' : ''})"/>`;
        if (e[1] !== undefined && e[1] !== null) L += `<text class="g-w" x="${(x1 + x2) / 2 - uy * 9}" y="${(y1 + y2) / 2 + ux * 9}">${esc(e[1])}</text>`;
      }
    });
    for (const u of list) {
      const [x, y] = pos.get(u);
      const p = ptr.get(u) || [];
      N += `<g class="g-n${p.length ? ' ptr' : ''}"><circle cx="${x}" cy="${y}" r="13"/><text x="${x}" y="${y}">${u}</text>${p.length ? `<text class="lbl" x="${x}" y="${y + 24}">${esc(p.join(' '))}</text>` : ''}</g>`;
    }
    return `<svg class="graph" viewBox="0 0 ${W} ${H}" role="img" aria-label="邻接表画成的图"><defs>
      <marker id="ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--mute)"/></marker>
      <marker id="ah2" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--chg)"/></marker></defs>${E}${L}${N}</svg>
      <div class="meta">画出了 ${list.length} 个点（最多 40 个）。按住的 u→v 边高亮。</div>`;
  }

  function fieldsView(v) {
    const f = v.view && v.view.fields; if (!f) return '';
    return '<table class="kv">' + f.map(([k, val]) => `<tr><td class="k">${esc(k)}</td><td class="v">${esc(val)}</td></tr>`).join('') + '</table>';
  }

  function cardHTML(v, scal) {
    const key = v.scope + ':' + v.name;
    const shape = v.viewShape || 'list';
    const canGrid = v.shape === 'grid', canAdj = v.shape === 'adj' || v.shape2 === 'adj';
    let ctl = '';
    if (canGrid || canAdj) {
      ctl += `<button data-shape="list" data-key="${esc(key)}" class="${shape === 'list' ? 'on' : ''}">列表</button>`;
      if (canGrid) ctl += `<button data-shape="grid" data-key="${esc(key)}" class="${shape === 'grid' ? 'on' : ''}">网格</button>`;
      if (canAdj) ctl += `<button data-shape="adj" data-key="${esc(key)}" class="${shape === 'adj' ? 'on' : ''}">图</button>`;
    }
    const view = v.view;
    const pageable = view && (view.items || view.entries) && v.size;
    if (shape === 'grid' && view) {
      ctl += `<button data-gpage="${esc(key)}" data-dr="-10" data-dc="0" title="上移 10 行">↑</button><button data-gpage="${esc(key)}" data-dr="10" data-dc="0" title="下移 10 行">↓</button><button data-gpage="${esc(key)}" data-dr="0" data-dc="-10" title="左移 10 列">←</button><button data-gpage="${esc(key)}" data-dr="0" data-dc="10" title="右移 10 列">→</button>`;
    } else if (pageable) {
      const st = view.start || 0;
      const count = S.pageSize;
      ctl += `<button data-page="${esc(key)}" data-dir="-1" ${st === 0 ? 'disabled' : ''} title="前 ${count} 项">◀</button><button data-page="${esc(key)}" data-dir="1" ${st + count >= v.size ? 'disabled' : ''} title="后 ${count} 项">▶</button><input data-jump="${esc(key)}" placeholder="跳到下标" title="输入下标后按 Enter；下标从 0 开始" inputmode="numeric" aria-label="${esc(v.name)} 跳到下标">`;
    }
    let body = '';
    if (v.viewError) body = `<div class="meta">读取失败：${esc(v.viewError)}</div>`;
    else if (shape === 'grid') body = gridView(v, key);
    else if (shape === 'adj') body = graphView(v, scal);
    else if (v.kind === 'map') body = mapView(v, key);
    else if (v.kind === 'string') body = `<div class="strv">${esc(view ? view.value : v.value)}</div>`;
    else if (v.kind === 'struct' || v.kind === 'pair' || v.kind === 'tuple') body = fieldsView(v);
    else if (v.kind === 'pointer') body = `<div class="mono">${esc(v.value)}</div>`;
    else body = listView(v, key, scal);
    let meta = '';
    if (pageable && shape === 'list') {
      const st = view.start || 0, cnt = (view.items || view.entries).length;
      meta = `<div class="meta">显示 [${st}..${st + cnt - 1}]，共 ${Number(v.size).toLocaleString()} 项${v.kind === 'heap' ? '，按底层堆数组顺序，[0] 是堆顶' : ''}</div>`;
    }
    return `<div class="card" data-card="${esc(key)}"><div class="card-h"><span class="n">${esc(v.name)}</span><span class="t" title="${esc(v.type)}">${esc(v.type)}${v.size != null ? `，size=${Number(v.size).toLocaleString()}` : ''}</span><span class="ctl">${ctl}</span></div><div class="card-b">${body}${meta}</div></div>`;
  }

  function snapshotMap(live) {
    const m = new Map();
    if (!live) return m;
    for (const v of live.vars) {
      const key = v.scope + ':' + v.name;
      if (v.kind === 'scalar' || v.kind === 'pointer') { m.set(key, v.value); continue; }
      const view = v.view; if (!view) continue;
      if (view.items) view.items.forEach((c, i) => m.set(key + '#' + (view.start + i), c[0]));
      if (view.entries) view.entries.forEach(([k, val]) => m.set(key + '#' + k, val));
      if (view.cells) view.cells.forEach((row, i) => row.forEach((c, j) => m.set(`${key}#${view.row + i},${view.col + j}`, c[0])));
    }
    return m;
  }

  const collapsed = new Set();
  function groupHTML(key, title, count, content, className = 'value-group') {
    if (!count) return '';
    return `<details class="${className}" data-collapse="${esc(key)}"${collapsed.has(key) ? '' : ' open'}><summary>${esc(title)}<span class="group-count">${count}</span></summary><div class="group-body">${content}</div></details>`;
  }
  function applyVisualStyles(el) {
    // CSSOM assignments are allowed by the Webview CSP; HTML style attributes are not.
    for (const cell of el.querySelectorAll('[data-heat]')) cell.style.backgroundColor = `rgba(55,148,255,${Number(cell.dataset.heat)})`;
  }
  $('#vars').addEventListener('toggle', e => {
    const key = e.target.dataset.collapse;
    if (key) { if (e.target.open) collapsed.delete(key); else collapsed.add(key); }
  }, true);

  function renderLive() {
    const el = $('#vars');
    const L = S.live;
    if (!L || !L.frame) {
      el.innerHTML = S.trace ? '' : `<div class="empty">打开 C/C++ 文件，点「编译并调试」。<br>暂停后查看变量；用「录制轨迹」回看执行过程。<br>首次优先使用 CPH 样例，可点「输入」切换。</div>`;
      if (S.trace) renderTraceState();
      return;
    }
    const scal = scalarValues();
    const chip = v => {
      const key = v.scope + ':' + v.name;
      const ch = S.prevLive.size && S.prevLive.has(key) && S.prevLive.get(key) !== v.value;
      return `<span class="sc${ch ? ' ch' : ''}" title="${esc(v.type)}${v.inf ? '，' + esc(v.inf) + ' = ' + esc(v.raw) : ''}"><span class="n">${esc(v.name)}</span> = <span class="v">${esc(v.value)}</span></span>`;
    };
    const isChip = v => v.kind === 'scalar' || v.kind === 'pointer';
    const stlKinds = new Set(['vector', 'stdarray', 'seq', 'set', 'map', 'heap', 'stack', 'queue', 'string', 'pair', 'tuple', 'bitset']);
    let h = `<div class="grp">停在 <span class="mono">${esc(L.frame.func)}()</span> 第 ${L.frame.line} 行</div>`;
    for (const scope of ['local', 'global']) {
      const vars = L.vars.filter(v => v.scope === scope);
      const scalars = vars.filter(isChip);
      const arrays = vars.filter(v => v.kind === 'array');
      const stl = vars.filter(v => stlKinds.has(v.kind));
      const other = vars.filter(v => !isChip(v) && v.kind !== 'array' && !stlKinds.has(v.kind));
      let body = groupHTML(scope + ':scalars', '标量与指针', scalars.length, `<div class="scalars">${scalars.map(chip).join('')}</div>`);
      body += groupHTML(scope + ':arrays', '原生数组', arrays.length, arrays.map(v => cardHTML(v, scal)).join(''));
      body += groupHTML(scope + ':stl', 'STL 容器与对象', stl.length, stl.map(v => cardHTML(v, scal)).join(''));
      body += groupHTML(scope + ':objects', '结构体与其他对象', other.length, other.map(v => cardHTML(v, scal)).join(''));
      h += groupHTML('scope:' + scope, scope === 'local' ? `局部变量 · ${L.frame.func}() 当前栈帧` : '全局变量', vars.length, body, 'scope-group');
    }
    el.innerHTML = h;
    applyVisualStyles(el);
  }

  $('#vars').addEventListener('click', e => {
    const sh = e.target.closest('[data-shape]');
    if (sh) { send({ type: 'shape', key: sh.dataset.key, shape: sh.dataset.shape }); return; }
    const pg = e.target.closest('[data-page]');
    if (pg) {
      const key = pg.dataset.page; const v = findVar(key); if (!v || !v.view) return;
      const st = Math.max(0, Math.min((v.size || 0) - 1, (v.view.start || 0) + S.pageSize * Number(pg.dataset.dir)));
      requestPage(v, key, st);
      return;
    }
    const gp = e.target.closest('[data-gpage]');
    if (gp) {
      const key = gp.dataset.gpage; const v = findVar(key); if (!v || !v.view) return;
      const row = Math.max(0, (v.view.row || 0) + Number(gp.dataset.dr)), col = Math.max(0, (v.view.col || 0) + Number(gp.dataset.dc));
      send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'grid', row, col });
      return;
    }
    const back = e.target.closest('[data-golive]');
    if (back) send({ type: 'live' });
    const rp = e.target.closest('[data-replay]');
    if (rp) send({ type: 'replay' });
  });
  $('#vars').addEventListener('keydown', e => {
    const inp = e.target.closest('input[data-jump]');
    if (!inp || e.key !== 'Enter') return;
    const key = inp.dataset.jump; const v = findVar(key); const k = parseInt(inp.value, 10);
    if (!v || Number.isNaN(k)) return;
    if (k < 0 || (v.size != null && k >= v.size)) { addLog({ type: 'err', text: `下标 ${k} 越界：${v.name} 共 ${v.size} 项（0..${v.size - 1}）` }); return; }
    requestPage(v, key, k);
  });
  function findVar(key) { return S.live && S.live.vars.find(x => x.scope + ':' + x.name === key); }
  function requestPage(v, key, start) { send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'list', start }); }

  // ---------------------------------------------------------------- 轨迹视图
  function renderTraceState() {
    const st = S.traceState; if (!st) return;
    const el = $('#vars');
    const chip = v => `<span class="sc${v.changed ? ' ch' : ''}"><span class="n">${esc(v.name)}</span> = <span class="v">${esc(v.value)}</span></span>`;
    let h = `<div class="banner"><span>轨迹 · <b>第 ${st.step} 步</b> · 第 ${st.line} 行 · <span class="mono">${esc(st.fn)}()</span>${st.depth ? `，调用深度 ${st.depth}` : ''}${st.entry ? '，刚进入函数' : ''}<br>仅含已录制值；重放后可查完整变量。</span><span class="grow"></span>${S.hasSession && S.live && S.live.frame ? '<button data-golive title="查看调试器当前停下的位置">回到实时</button>' : ''}<button class="primary" data-replay title="按录制时的输入重新运行到此步，再查询变量或继续单步">重放到此步</button></div>`;
    const scal = new Map();
    for (const v of [...st.globals, ...st.locals]) { const n = Number(v.value); if (Number.isFinite(n)) scal.set(v.name, n); }
    const arrayHTML = a => {
      const ptrs = (S.live && S.live.pointers && S.live.pointers[a.base]) || S.tracePointers[a.base] || [];
      let cells = '<div class="cells trace-cells">';
      for (const [idx, val, ch] of a.cells) {
        const m = /^\[(-?\d+)\]$/.exec(idx);
        const p = m ? ptrs.filter(x => scal.get(x) === Number(m[1])) : [];
        cells += `<div class="cell${ch ? ' ch' : ''}"><span class="i">${esc(idx.replace(/^\[|\]$/g, ''))}</span><span class="v">${esc(val)}</span><span class="p">${esc(p.join(' '))}</span></div>`;
      }
      cells += '</div>';
      return `<div class="card" data-trace-array="${esc(a.id || (a.scope || 'unknown') + ':' + a.base)}"><div class="card-h"><span class="n">${esc(a.base)}</span><span class="t" title="来自源码中的下标访问；完整内容可在重放后查询">已录制下标</span></div><div class="card-b">${cells}</div></div>`;
    };
    for (const scope of ['local', 'global']) {
      const vars = scope === 'local' ? st.locals : st.globals;
      const arrays = st.arrays.filter(a => a.scope === scope);
      let body = groupHTML(scope + ':scalars', '已录制变量', vars.length, `<div class="scalars">${vars.map(chip).join('')}</div>`);
      body += groupHTML(scope + ':samples', '数组与容器的已录制下标', arrays.length, arrays.map(arrayHTML).join(''));
      h += groupHTML('scope:' + scope, scope === 'local' ? `局部变量 · ${st.fn}() 当前栈帧` : '全局变量', vars.length + arrays.length, body, 'scope-group');
    }
    const unknown = st.arrays.filter(a => !a.scope);
    h += groupHTML('scope:unknown', '已录制下标（旧轨迹未记录作用域）', unknown.length, unknown.map(arrayHTML).join(''), 'scope-group');
    if (!st.locals.length && !st.globals.length && !st.arrays.length) h += '<div class="empty">这一步没有已录制变量。</div>';
    el.innerHTML = h;
  }

  // ---------------------------------------------------------------- 时间线
  const PALETTE = ['#2f8f6b', '#3b6ea5', '#a1683a', '#7c5fb8', '#9a4a6b', '#5f8f2f', '#2f7f8f', '#8f7a2f'];
  const ROW_STRIP = 40, ROW_W = 16;
  const cv = $('#tl-canvas');
  let dragging = false, lastSeek = 0, pendingSeek = null;

  function renderTimeline() {
    const T = S.trace;
    $('#timeline').hidden = !T || !T.steps;
    if (!T || !T.steps) return;
    const st = S.cursor;
    $('#tl-pos').textContent = `第 ${st} / ${T.steps - 1} 步`;
    $('#tl-pos').title = '步骤从 0 开始编号；点击或拖动时间线选步';
    $('#tl-where').textContent = st >= 0 ? `第 ${T.lines[st]} 行，${T.fns[T.fnIdx[st]]}()${T.meta && T.meta.truncated ? '　（轨迹未录完）' : ''}` : '';
    $('#tl-live').hidden = !(S.hasSession && S.live && S.live.frame && S.viewTrace);
    let lab = '<div class="strip-l"><span>执行过程</span></div>';
    S.watches.forEach((w, i) => { lab += `<div title="${esc(w.expr)}"><span>${esc(w.expr)}</span><b class="mono watch-value">${esc(S.watchValues[i] ?? '')}</b><button data-unwatch="${esc(w.expr)}" aria-label="移除监视 ${esc(w.expr)}" title="移除">×</button></div>`; });
    $('#tl-labels').innerHTML = lab;
    $('#tl-legend').innerHTML = T.fns.slice(0, 8).map((f, i) => `<span><i class="fn-color-${i}"></i>${esc(f)}()</span>`).join('') +
      `<span title="柱高与源码缩进、调用深度相关">柱高：嵌套层次 · 菱形：监视值变化</span>`;
    drawCanvas();
  }

  function drawCanvas() {
    const T = S.trace; if (!T) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 600;
    const h = ROW_STRIP + S.watches.length * ROW_W + 2;
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const N = T.steps;
    const style = getComputedStyle(document.body);
    g.fillStyle = style.getPropertyValue('--vscode-editor-background') || '#141414';
    g.fillRect(0, 0, w, ROW_STRIP);
    const level = s => (S.indent[T.lines[s] - 1] ?? 1) + Math.min(T.depth[s], 6) * 0.25;
    const bar = (x, bw, s, lv, fi) => {
      const hh = Math.min(ROW_STRIP - 4, 8 + lv * 7);
      g.globalAlpha = s <= S.cursor ? 1 : 0.45;
      g.fillStyle = PALETTE[fi % PALETTE.length];
      g.fillRect(x, ROW_STRIP - hh, bw, hh);
    };
    if (N <= w) {
      // 步数少：每一步一根柱子
      const bw = Math.max(1, w / N - (w / N > 3 ? 1 : 0));
      for (let s = 0; s < N; s++) bar(s / N * w, bw, s, level(s), T.fnIdx[s]);
    } else {
      // 步数多：每个像素取这一段里嵌套最深的一步
      const cols = Math.floor(w);
      for (let x = 0; x < cols; x++) {
        const a = Math.floor(x * N / cols), b = Math.max(a + 1, Math.floor((x + 1) * N / cols));
        let best = -1, fi = T.fnIdx[a];
        for (let s = a; s < b; s++) { const lv = level(s); if (lv > best) { best = lv; fi = T.fnIdx[s]; } }
        bar(x, 1, a, best, fi);
      }
    }
    g.globalAlpha = 1;
    // 监视行
    S.watches.forEach((wt, i) => {
      const y = ROW_STRIP + i * ROW_W;
      g.fillStyle = 'rgba(128,128,128,0.08)';
      g.fillRect(0, y + 1, w, ROW_W - 2);
      g.fillStyle = style.getPropertyValue('--vscode-charts-yellow') || '#e2b85c';
      for (const [s] of wt.marks) {
        const x = (s + 0.5) / N * w, cy = y + ROW_W / 2;
        g.beginPath(); g.moveTo(x, cy - 5); g.lineTo(x + 4, cy); g.lineTo(x, cy + 5); g.lineTo(x - 4, cy); g.closePath(); g.fill();
      }
    });
    if (S.cursor >= 0) {
      const x = (S.cursor + 0.5) / N * w;
      g.fillStyle = '#ffcc00';
      g.fillRect(Math.round(x) - 1, 0, 2, h);
    }
  }

  function stepAt(ev) {
    const r = cv.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width - 1, ev.clientX - r.left));
    return Math.floor(x / r.width * S.trace.steps);
  }
  function markerAt(ev) {
    const r = cv.getBoundingClientRect();
    const y = ev.clientY - r.top;
    if (y < ROW_STRIP) return null;
    const i = Math.floor((y - ROW_STRIP) / ROW_W);
    const wt = S.watches[i]; if (!wt) return null;
    const x = ev.clientX - r.left;
    let best = null, bd = 6;
    for (const [s, v] of wt.marks) { const mx = (s + 0.5) / S.trace.steps * r.width; const d = Math.abs(mx - x); if (d < bd) { bd = d; best = { s, v, expr: wt.expr }; } }
    return best;
  }
  function seek(s) {
    if (!S.trace) return;
    s = Math.max(0, Math.min(S.trace.steps - 1, s));
    S.cursor = s; S.viewTrace = true;
    drawCanvas();
    $('#tl-pos').textContent = `第 ${s} / ${S.trace.steps - 1} 步`;
    const now = Date.now();
    if (now - lastSeek > 40) { lastSeek = now; send({ type: 'seek', step: s }); }
    else { clearTimeout(pendingSeek); pendingSeek = setTimeout(() => { lastSeek = Date.now(); send({ type: 'seek', step: S.cursor }); }, 45); }
  }
  cv.addEventListener('pointerdown', ev => {
    if (!S.trace) return;
    const mk = markerAt(ev);
    if (mk) { seek(mk.s); return; }
    dragging = true; cv.setPointerCapture(ev.pointerId); seek(stepAt(ev));
  });
  cv.addEventListener('pointermove', ev => {
    if (!S.trace) return;
    if (dragging) { seek(stepAt(ev)); return; }
    const tip = $('#tip');
    const mk = markerAt(ev);
    const s = mk ? mk.s : stepAt(ev);
    tip.hidden = false;
    tip.textContent = mk ? `第 ${mk.s} 步：${mk.expr} → ${mk.v}` : `第 ${s} 步，第 ${S.trace.lines[s]} 行`;
    tip.style.left = Math.min(window.innerWidth - 220, ev.clientX + 12) + 'px';
    tip.style.top = (ev.clientY + 14) + 'px';
  });
  cv.addEventListener('pointerleave', () => { $('#tip').hidden = true; });
  cv.addEventListener('pointerup', () => { dragging = false; });
  cv.addEventListener('keydown', ev => {
    if (!S.trace) return;
    const big = Math.max(1, Math.round(S.trace.steps / 20));
    const k = ev.key;
    if (k === 'ArrowRight') seek(S.cursor + 1);
    else if (k === 'ArrowLeft') seek(S.cursor - 1);
    else if (k === 'PageDown') seek(S.cursor + big);
    else if (k === 'PageUp') seek(S.cursor - big);
    else if (k === 'Home') seek(0);
    else if (k === 'End') seek(S.trace.steps - 1);
    else return;
    ev.preventDefault();
  });
  $('#tl-prev').onclick = () => seek(S.cursor - 1);
  $('#tl-next').onclick = () => seek(S.cursor + 1);
  $('#tl-live').onclick = () => send({ type: 'live' });
  $('#tl-replay').onclick = () => send({ type: 'replay' });
  $('#tl-labels').addEventListener('click', e => { const b = e.target.closest('[data-unwatch]'); if (b) send({ type: 'removeWatch', expr: b.dataset.unwatch }); });
  new ResizeObserver(() => drawCanvas()).observe(cv);

  // ---------------------------------------------------------------- 输出与查询
  function renderStdout() {
    const pre = $('#stdout pre');
    if (S.stdout) { pre.className = ''; pre.textContent = S.stdout.length > STDOUT_DISPLAY ? '…' + S.stdout.slice(-STDOUT_DISPLAY) : S.stdout; pre.scrollTop = pre.scrollHeight; }
    else { pre.className = 'em'; pre.textContent = '还没有输出'; }
    $('#out-len').textContent = S.stdout ? `${S.stdout.length > STDOUT_DISPLAY ? '末 ' : ''}${Math.min(S.stdout.length, STDOUT_DISPLAY).toLocaleString()} 字符` : '';
    $('#out-len').title = S.stdout ? `面板保留最近 ${S.stdout.length.toLocaleString()} 字符；完整输出保存在构建目录的 output.txt。` : '';
  }
  function logHTML(e) {
    const steps = e.steps && e.steps.length ? ' ' + e.steps.slice(0, 40).map(s => `<a data-seek="${s}">#${s}</a>`).join('') : '';
    return `<div class="lg ${esc(e.type)}">${esc(e.text)}${e.type === 'out' && steps ? '<br>跳到：' + steps : ''}</div>`;
  }
  function addLog(e) {
    S.log.push(e); if (S.log.length > 300) S.log.shift();
    const el = $('#log'); el.insertAdjacentHTML('beforeend', logHTML(e));
    while (el.children.length > 300) el.firstChild.remove();
    el.scrollTop = el.scrollHeight;
  }
  function renderLog() { const el = $('#log'); el.innerHTML = S.log.map(logHTML).join(''); el.scrollTop = el.scrollHeight; }
  $('#log').addEventListener('click', e => { const a = e.target.closest('[data-seek]'); if (a) { seek(Number(a.dataset.seek)); } });
  const CHIPS = [
    ['help', true, '查看查询示例'],
    ['count(a[1..n] != 0)', false, '统计非零项；将 a、n 换成你的变量'],
    ['max(a[1..n])', false, '查询区间最大值；将 a、n 换成你的变量'],
    ['goto ', false, '录制后按条件定位，例如 goto u == 4'],
    ['changes ', false, '录制后列出变量变化，例如 changes ans'],
    ['watch ', false, '在时间线上标记表达式的变化，例如 watch ans'],
    ['line ', false, '录制后定位到某行，例如 line 20'],
  ];
  $('#chips').innerHTML = CHIPS.map(([t, run, title]) => `<button data-chip="${esc(t)}" data-run="${run ? 1 : ''}" title="${esc(title)}">${esc(t.trim())}</button>`).join('');
  $('#chips').addEventListener('click', e => {
    const b = e.target.closest('[data-chip]'); if (!b) return;
    if (b.dataset.run) { send({ type: 'query', text: b.dataset.chip }); return; }
    const q = $('#q'); q.value = b.dataset.chip; q.focus(); q.setSelectionRange(q.value.length, q.value.length);
  });
  const hist = []; let hi = -1;
  $('#q').addEventListener('keydown', e => {
    const q = e.target;
    if (e.key === 'Enter' && q.value.trim()) { hist.push(q.value); hi = hist.length; send({ type: 'query', text: q.value }); q.value = ''; }
    else if (e.key === 'ArrowUp' && hist.length) { hi = Math.max(0, hi - 1); q.value = hist[hi]; e.preventDefault(); }
    else if (e.key === 'ArrowDown' && hist.length) { hi = Math.min(hist.length, hi + 1); q.value = hist[hi] ?? ''; e.preventDefault(); }
  });

  // ---------------------------------------------------------------- 消息
  S.tracePointers = {};
  window.addEventListener('message', ev => {
    const m = ev.data;
    switch (m.type) {
      case 'reset':
        clearTimeout(pendingSeek); dragging = false;
        Object.assign(S, { live: null, prevLive: new Map(), trace: null, indent: [], cursor: -1, traceState: null, viewTrace: false, tracePointers: {}, watches: [], watchValues: [], stdout: '', hasTrace: false });
        $('#tip').hidden = true;
        renderLive(); renderTimeline(); renderStdout();
        break;
      case 'status':
        Object.assign(S, { status: m.text, phase: m.phase, hasSession: m.hasSession, hasTrace: m.hasTrace });
        if (m.input !== undefined) S.input = m.input;
        if (m.source !== undefined) S.source = m.source;
        if (m.sourceFile !== undefined) S.sourceFile = m.sourceFile;
        renderBar(); renderTimeline(); break;
      case 'input': S.input = m.input; renderBar(); break;
      case 'live':
        if (Number.isInteger(m.pageSize) && m.pageSize > 0) S.pageSize = m.pageSize;
        S.prevLive = snapshotMap(S.live && S.live.frame ? S.live : null);
        S.live = m.frame ? { frame: m.frame, vars: m.vars, pointers: m.pointers || {} } : null;
        if (m.pointers) S.tracePointers = m.pointers;
        S.viewTrace = false;
        renderLive(); renderTimeline();
        break;
      case 'window': {
        if (Number.isInteger(m.pageSize) && m.pageSize > 0) S.pageSize = m.pageSize;
        const v = findVar(m.key);
        if (v) { S.prevLive = snapshotMap(S.live); v.view = m.view; renderLive(); }
        break;
      }
      case 'trace': S.trace = m.summary; S.indent = m.indent || []; S.cursor = 0; renderTimeline(); break;
      case 'traceState':
        S.traceState = m.state; S.cursor = m.state.step; S.viewTrace = !!m.view;
        if (m.watchValues) S.watchValues = m.watchValues;
        if (S.viewTrace || !S.live) renderTraceState();
        renderTimeline();
        break;
      case 'cursor': S.cursor = m.step; renderTimeline(); break;
      case 'watches': S.watches = m.items; renderTimeline(); break;
      case 'log': addLog(m.entry); break;
      case 'logAll': S.log = m.entries.slice(); renderLog(); break;
      case 'stdout': S.stdout = ((m.append ? S.stdout : '') + m.text).slice(-STDOUT_KEEP); renderStdout(); break;
    }
  });

  renderBar(); renderLive(); renderStdout();
  send({ type: 'ready' });
})();

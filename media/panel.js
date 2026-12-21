// CP-VIZ 面板 v0.2.0：变量可视化、图/网格/堆/树/位掩码、执行时间线、批量样例结果、查询栏
(function () {
  'use strict';
  const vscode = typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : { postMessage: m => window.__sent && window.__sent.push(m), getState: () => null, setState: () => {} };
  const $ = (s, el = document) => el.querySelector(s);
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const send = m => vscode.postMessage(m);
  const STDOUT_KEEP = 200000, STDOUT_DISPLAY = 20000;
  const LOG_TYPES = new Set(['in', 'out', 'err', 'sys']);

  // 持久化 UI 偏好
  const saved = (() => { try { return vscode.getState() || {}; } catch { return {}; } })();
  const collapsed = new Set(Array.isArray(saved.collapsed) ? saved.collapsed : []);
  const cardCollapsed = new Set(Array.isArray(saved.cardCollapsed) ? saved.cardCollapsed : []);
  const pinnedCards = new Set(Array.isArray(saved.pinnedCards) ? saved.pinnedCards : []);
  const hist = Array.isArray(saved.hist) ? saved.hist.slice(-100) : [];
  let hi = hist.length, draftQuery = '';

  const treeMode = new Set(Array.isArray(saved.treeMode) ? saved.treeMode : []);
  const charGrid = new Set(Array.isArray(saved.charGrid) ? saved.charGrid : []);
  const gridTranspose = new Set(Array.isArray(saved.gridTranspose) ? saved.gridTranspose : []);
  const scalarBin = new Set(Array.isArray(saved.scalarBin) ? saved.scalarBin : []);
  const graphLayout = new Map(Array.isArray(saved.graphLayout) ? saved.graphLayout : []);
  const graphDirected = new Map(Array.isArray(saved.graphDirected) ? saved.graphDirected : []);
  const graphOverlay = new Map(Array.isArray(saved.graphOverlay) ? saved.graphOverlay : []);
  const graphCoords = new Map();
  const graphViewBox = new Map();
  const overlayCache = new Map();
  const overlayRequested = new Set();

  let showAllBin = !!saved.showAllBin;
  let graphSvgSeq = 0;

  function persistState() {
    try {
      vscode.setState({
        collapsed: [...collapsed].slice(0, 120),
        cardCollapsed: [...cardCollapsed].slice(0, 120),
        pinnedCards: [...pinnedCards].slice(0, 60),
        hist: hist.slice(-100),
        treeMode: [...treeMode].slice(0, 60),
        charGrid: [...charGrid].slice(0, 60),
        gridTranspose: [...gridTranspose].slice(0, 60),
        scalarBin: [...scalarBin].slice(0, 60),
        graphLayout: [...graphLayout.entries()].slice(0, 60),
        graphDirected: [...graphDirected.entries()].slice(0, 60),
        graphOverlay: [...graphOverlay.entries()].slice(0, 60),
        showAllBin,
      });
    } catch { /* ignore */ }
  }

  const S = {
    status: '', phase: 'idle', hasSession: false, hasTrace: false, isTab: false,
    input: '', source: '', sourceFile: '', pageSize: 10,
    live: null, lastStopSeq: null, lastFrameKey: null,
    prevLive: new Map(), prevSizes: new Map(), prevKeys: new Map(),
    trace: null, indent: [], cursor: -1, traceState: null, viewTrace: false, tracePointers: {},
    watches: [], watchValues: [], log: [], stdout: '',
    runAll: null, runAllCollapsed: false, runAllSelected: null,
    tlStart: 0, tlEnd: 0, tlFilterFn: -1, tlPlaying: false, tlSpeed: 1,
  };

  document.getElementById('app').innerHTML = `
  <header class="bar">
    <span class="status" id="status" role="status" aria-live="polite"></span>
    <span class="source" id="source" hidden></span>
    <div class="bar-actions">
      <button type="button" class="primary" id="b-debug">▶ 编译并调试</button>
      <button type="button" id="b-runall" title="编译(-O2)并运行全部 CPH 样例 (Ctrl+Shift+F5)" aria-label="编译并运行全部 CPH 样例">▶▶ 全测</button>
      <button type="button" id="b-record">● 录制轨迹</button>
      <button type="button" id="b-input"></button>
      <button type="button" id="b-popout" title="在编辑器标签页打开宽屏可视化面板" aria-label="在编辑器标签页打开可视化面板">⤢</button>
    </div>
  </header>
  <section id="runall" hidden aria-label="批量样例运行结果"></section>
  <section id="timeline" hidden>
    <div class="tl-head">
      <span>时间线</span><b id="tl-pos"></b><span id="tl-where"></span>
      <button type="button" id="tl-prev" title="查看轨迹上一步 (←)" aria-label="轨迹上一步">◀</button>
      <button type="button" id="tl-play" title="自动播放/暂停轨迹 (Space)" aria-label="播放或暂停轨迹">▶</button>
      <button type="button" id="tl-next" title="查看轨迹下一步 (→)" aria-label="轨迹下一步">▶|</button>
      <button type="button" id="tl-speed" title="切换播放速度" aria-label="切换播放速度">1x</button>
      <button type="button" id="tl-zout" title="缩小时间线 (-)" aria-label="缩小时间线">−</button>
      <button type="button" id="tl-zin" title="放大时间线 (+)" aria-label="放大时间线">+</button>
      <button type="button" id="tl-zrst" title="重置时间线缩放 (0)" aria-label="重置时间线缩放" hidden>1:1</button>
      <span class="tl-zoom-info" id="tl-zinfo" hidden></span>
      <span class="grow"></span>
      <button type="button" id="tl-live" title="查看调试器当前停下的位置">回到实时</button>
      <button type="button" id="tl-replay" class="primary" title="按录制时的输入重新运行到此步，再查询完整变量或继续单步">重放到此步</button>
    </div>
    <div class="tl-body"><div class="tl-labels" id="tl-labels"></div><canvas id="tl-canvas" tabindex="0" role="slider" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-label="执行时间线，左右方向键逐步回看，滚轮缩放" title="点击或拖动选步；滚轮缩放；← / → 逐步回看，Shift+←/→ 跨 10 步，Space 播放"></canvas></div>
    <div class="legend" id="tl-legend"></div>
  </section>
  <div class="main">
    <section id="vars" aria-label="变量可视化"></section>
    <aside id="side" aria-label="输出与查询">
      <div class="side-sec" id="stdout"><div class="h"><span>标准输出</span><span id="out-len"></span></div><pre class="em">还没有输出</pre></div>
      <div class="side-sec query-heading"><div class="h"><span>查询 <span class="q-mode" id="q-mode">实时</span></span><span><button type="button" class="ghost" id="b-clear-log" title="清空查询记录" aria-label="清空查询记录">清空</button></span></div></div>
      <div id="log" aria-live="polite"></div>
      <div class="chips" id="chips"></div>
      <div class="q-hint" id="q-hint" hidden></div>
      <div class="qin"><span>›</span><input id="q" placeholder="输入表达式、命令或 help（Tab 补全）" title="Enter 提交，Tab 自动补全变量与命令，↑ / ↓ 查看输入历史。" autocomplete="off" spellcheck="false" aria-label="查询变量或执行轨迹"><button type="button" id="q-send" title="执行查询 (Enter)" aria-label="执行查询">运行</button></div>
    </aside>
  </div>
  <div class="tip" id="tip" hidden></div>`;

  // ---------------------------------------------------------------- 顶栏
  function renderBar() {
    const statusEl = $('#status');
    statusEl.textContent = S.status;
    statusEl.title = S.status;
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
    $('#b-runall').disabled = !!(S.runAll && S.runAll.running);
    $('#b-runall').textContent = S.runAll && S.runAll.running ? '▶▶ 运行中…' : '▶▶ 全测';
    $('#b-popout').hidden = !!S.isTab;
    updateQueryMode();
  }
  $('#b-debug').onclick = () => send({ type: 'debug' });
  $('#b-runall').onclick = () => send({ type: 'runAll' });
  $('#b-record').onclick = () => send({ type: 'record' });
  $('#b-input').onclick = () => send({ type: 'pickInput' });
  $('#b-popout').onclick = () => send({ type: 'popout' });

  // ---------------------------------------------------------------- 批量样例结果条
  function renderRunAll() {
    const box = $('#runall');
    const R = S.runAll;
    if (!R) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    const cases = Array.isArray(R.cases) ? R.cases : [];
    const ac = cases.filter(c => c.verdict === 'AC').length;
    const done = cases.filter(c => c.verdict !== 'RUN').length;
    const summary = R.error
      ? '编译/运行失败'
      : R.running
        ? `全测运行中 (${done}/${cases.length})`
        : cases.length ? `全测完成：${ac}/${cases.length} AC` : '未找到 CPH 样例';
    const meta = [
      R.source ? esc(R.source) : '',
      R.compileMs != null ? `编译 ${Math.round(R.compileMs)}ms` : '',
      R.flags ? esc(R.flags) : '',
    ].filter(Boolean).join(' · ');
    let h = `<div class="ra-head"><span class="ra-summary">${esc(summary)}</span>${meta ? `<span class="ra-meta">${meta}</span>` : ''}<span class="grow"></span><button type="button" class="ghost" data-ra-toggle aria-label="${S.runAllCollapsed ? '展开样例结果' : '折叠样例结果'}">${S.runAllCollapsed ? '展开' : '收起'}</button><button type="button" class="ghost" data-ra-close aria-label="关闭批量样例结果" title="关闭">×</button></div>`;
    if (!S.runAllCollapsed) {
      if (R.error) h += `<div class="ra-err">${esc(R.error)}</div>`;
      if (cases.length) {
        h += '<div class="ra-cases">';
        for (const c of cases) {
          const v = ['AC', 'WA', 'TLE', 'RE', 'SKIP', 'RUN'].includes(c.verdict) ? c.verdict : 'SKIP';
          const sel = S.runAllSelected === c.id;
          const extra = c.signal ? ` ${c.signal}` : (v === 'RE' && c.exitCode != null ? ` rc=${c.exitCode}` : '');
          h += `<div class="ra-case${sel ? ' sel' : ''}"><button type="button" class="ra-pill" data-ra-sel="${Number(c.id)}" aria-pressed="${sel}" title="点击查看样例 #${Number(c.idx)} 输出与差异">#${Number(c.idx)} <span class="ra-tag ${v}">${v}</span>${c.ms != null ? `<span class="ra-ms">${Math.round(c.ms)}ms${esc(extra)}</span>` : ''}</button><button type="button" class="ra-dbg" data-debug-case="${Number(c.id)}" title="切换到样例 #${Number(c.idx)} 并启动调试" aria-label="调试样例 #${Number(c.idx)}">调试</button></div>`;
        }
        h += '</div>';
        const cur = cases.find(c => c.id === S.runAllSelected) || cases.find(c => c.verdict === 'WA' || c.verdict === 'RE' || c.verdict === 'TLE');
        if (cur && (cur.diffLine != null || cur.stdoutPreview != null || cur.expectedPreview != null)) {
          h += `<div class="ra-diff">`;
          if (cur.diffLine != null) {
            h += `<div class="ra-diff-row"><span class="ra-diff-lbl">差异</span><span>样例 #${Number(cur.idx)} 第 ${Number(cur.diffLine)} 行</span></div>`;
            h += `<div class="ra-diff-row"><span class="ra-diff-lbl">实际</span><span class="ra-diff-val bad">${esc(cur.diffActual ?? '')}</span></div>`;
            h += `<div class="ra-diff-row"><span class="ra-diff-lbl">期望</span><span class="ra-diff-val exp">${esc(cur.diffExpected ?? '')}</span></div>`;
          } else {
            h += `<div class="ra-diff-row"><span class="ra-diff-lbl">样例#${Number(cur.idx)}</span><span>${esc(cur.verdict)}${cur.signal ? ' · ' + esc(cur.signal) : ''}</span></div>`;
            if (cur.stdoutPreview != null) h += `<div class="ra-diff-row"><span class="ra-diff-lbl">输出</span><span class="ra-diff-val">${esc(cur.stdoutPreview)}</span></div>`;
            if (cur.expectedPreview != null) h += `<div class="ra-diff-row"><span class="ra-diff-lbl">期望</span><span class="ra-diff-val exp">${esc(cur.expectedPreview)}</span></div>`;
          }
          h += `</div>`;
        }
      }
    }
    box.innerHTML = h;
  }
  $('#runall').addEventListener('click', e => {
    if (e.target.closest('[data-ra-close]')) { S.runAll = null; renderRunAll(); renderBar(); return; }
    if (e.target.closest('[data-ra-toggle]')) { S.runAllCollapsed = !S.runAllCollapsed; renderRunAll(); return; }
    const sel = e.target.closest('[data-ra-sel]');
    if (sel) {
      const id = Number(sel.dataset.raSel);
      S.runAllSelected = S.runAllSelected === id ? null : id;
      renderRunAll();
      return;
    }
    const dbg = e.target.closest('[data-debug-case]');
    if (dbg) send({ type: 'debugCase', caseId: Number(dbg.dataset.debugCase) });
  });

  // ---------------------------------------------------------------- 工具函数
  const isInf = c => c && c[2];
  function parseIntSafe(s) {
    const t = String(s ?? '').trim();
    if (!/^-?\d+$/.test(t)) return null;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : null;
  }
  function formatBin(valStr) {
    const t = String(valStr ?? '').trim();
    if (!/^-?\d+$/.test(t)) return '';
    try {
      let b = BigInt(t);
      const neg = b < 0n;
      if (neg) b = -b;
      const bits = b.toString(2);
      let pop = 0;
      for (let i = 0; i < bits.length; i++) if (bits[i] === '1') pop++;
      const shown = bits.length > 32 ? bits.slice(-32) + '…' : bits;
      return `${neg ? '-' : ''}0b${shown} (pop=${pop})`;
    } catch { return ''; }
  }
  function unquoteCppString(s) {
    const t = String(s ?? '');
    if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
      return t.slice(1, -1)
        .replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
        .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return t;
  }
  function formatCharCell(ch) {
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    if (ch === ' ') return '␣';
    if (ch === '\0') return '\\0';
    return ch;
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
  function nForDim(varName) {
    if (!S.live) return null;
    if (/^(e|edge|edges|q|qry|queries)$/i.test(varName || '')) return null;
    for (const cand of ['n', 'N', 'len', 'sz']) {
      const v = S.live.vars.find(x => x.name === cand && x.kind === 'scalar');
      if (v) {
        const n = Number(v.value);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
    return null;
  }
  function ptrsFor(name, scal) {
    const list = (S.live && S.live.pointers && S.live.pointers[name]) || [];
    const out = new Map();
    for (const p of list) if (scal.has(p)) { const k = scal.get(p); (out.get(k) || out.set(k, []).get(k)).push(p); }
    return out;
  }

  // ---------------------------------------------------------------- 快照与 Diff
  function snapshotMap(live, includeLocals = true) {
    const m = new Map();
    if (!live || !live.vars) return m;
    for (const v of live.vars) {
      if (!includeLocals && v.scope === 'local') continue;
      const key = v.scope + ':' + v.name;
      if (v.kind === 'scalar' || (v.kind === 'pointer' && (!v.view || (!v.view.fields && !v.view.items)))) {
        m.set(key, v.value);
        continue;
      }
      const view = v.view; if (!view) continue;
      if (v.kind === 'string') { m.set(key, view.rawText ?? view.value ?? v.value); continue; }
      if (view.fields) view.fields.forEach(([fk, fv]) => m.set(key + '.' + fk, fv));
      if (view.items) view.items.forEach((c, i) => m.set(key + '#' + ((view.start || 0) + i), c[0]));
      if (view.entries) {
        const occ = new Map();
        for (const [k, val] of view.entries) {
          const n = occ.get(k) || 0; occ.set(k, n + 1);
          m.set(`${key}#${k}${n ? '@' + n : ''}`, val);
        }
      }
      if (view.cells) view.cells.forEach((row, i) => row.forEach((c, j) => m.set(`${key}#${view.row + i},${view.col + j}`, c[0])));
    }
    return m;
  }
  function snapshotSizes(live, includeLocals = true) {
    const m = new Map();
    if (!live || !live.vars) return m;
    for (const v of live.vars) {
      if (!includeLocals && v.scope === 'local') continue;
      if (v.size != null) m.set(v.scope + ':' + v.name, v.size);
    }
    return m;
  }
  function snapshotKeys(live, includeLocals = true) {
    const m = new Map();
    if (!live || !live.vars) return m;
    for (const v of live.vars) {
      if (!includeLocals && v.scope === 'local') continue;
      const key = v.scope + ':' + v.name;
      const view = v.view; if (!view) continue;
      if (v.kind === 'map' && view.entries) {
        const ks = new Set(), occ = new Map();
        for (const [k] of view.entries) {
          const n = occ.get(k) || 0; occ.set(k, n + 1);
          ks.add(`${key}#${k}${n ? '@' + n : ''}`);
        }
        m.set(key, ks);
      } else if (v.kind === 'set' && view.items) {
        const cnt = new Map();
        for (const c of view.items) cnt.set(c[0], (cnt.get(c[0]) || 0) + 1);
        m.set(key, cnt);
      } else if (view.kind === 'adj' && view.rows) {
        const es = new Set();
        view.rows.forEach((row, i) => { const u = (view.start || 0) + i; for (const e of row) es.add(`${u}->${e[0]}:${e[1] ?? ''}`); });
        m.set(key, es);
      }
    }
    return m;
  }
  function isCellChanged(varKey, cellKey, val, idx, kind) {
    if (!S.prevLive.size && !S.prevSizes.size) return { ch: false, old: null, added: false };
    if (S.prevLive.has(cellKey) && S.prevLive.get(cellKey) !== val) return { ch: true, old: S.prevLive.get(cellKey), added: false };
    if ((kind === 'vector' || kind === 'seq' || kind === 'stack' || kind === 'queue' || kind === 'heap') && S.prevSizes.has(varKey) && idx >= S.prevSizes.get(varKey)) {
      return { ch: true, old: null, added: true };
    }
    return { ch: false, old: null, added: false };
  }

  // ---------------------------------------------------------------- 变量视图（实时）
  function cellHTML(idx, c, varKey, ptrs, dim, kind, forcedCh) {
    const s = c[0];
    const cellKey = varKey + '#' + idx;
    const diff = forcedCh !== undefined ? forcedCh : isCellChanged(varKey, cellKey, s, idx, kind);
    const isStr = /^"/.test(s);
    const inf = isInf(c);
    const tips = [];
    if (inf) tips.push(c[1] != null ? `${c[2]} = ${c[1]}` : String(c[2]));
    if (diff.added) tips.push('本步新增');
    else if (diff.ch && diff.old != null) tips.push(`原值: ${diff.old} → ${s}`);
    const titleAttr = tips.length ? ` title="${esc(tips.join('；'))}"` : '';
    return `<div class="cell${diff.ch ? ' ch' : ''}${dim ? ' dim' : ''}"><span class="i">${idx}</span><span class="v${isStr ? ' s' : ''}${inf ? ' inf' : ''}"${titleAttr}>${esc(s)}</span><span class="p">${esc(ptrs.join(' '))}</span></div>`;
  }

  function bitsetView(v, key) {
    const view = v.view; if (!view) return '<div class="meta">（没有内容）</div>';
    const items = view.items || [];
    const start = view.start || 0;
    const ones = view.onesCount != null ? view.onesCount : items.filter(c => c[0] === '1' || c[1] === 1).length;
    const setBits = Array.isArray(view.setBits) ? view.setBits : items.map((c, i) => (c[0] === '1' || c[1] === 1) ? start + i : -1).filter(x => x >= 0);
    let h = `<div class="bit-summary"><span>popcount: <b>${ones}</b></span>`;
    if (view.bitsHex) h += `<span>hex: <b>${esc(view.bitsHex)}</b></span>`;
    if (setBits.length) {
      const shown = setBits.slice(0, 16).join(', ') + (setBits.length > 16 ? ', …' : '');
      h += `<span title="置为 1 的位下标">置位: <b>{${esc(shown)}}</b></span>`;
    } else h += `<span>全 0</span>`;
    h += '</div>';
    if (items.length) {
      h += '<div class="bit-strip">';
      items.forEach((c, i) => {
        const idx = start + i;
        const on = c[0] === '1' || c[1] === 1;
        const diff = isCellChanged(key, key + '#' + idx, c[0], idx, 'bitset');
        const gap = (i + 1) % 4 === 0 && i + 1 < items.length;
        h += `<div class="bit${on ? ' b1' : ''}${diff.ch ? ' ch' : ''}${gap ? ' grp-gap' : ''}" title="[${idx}] = ${on ? 1 : 0}${diff.ch && diff.old != null ? ` (原: ${diff.old})` : ''}"><span class="i">${idx}</span><span class="b">${on ? '1' : '0'}</span></div>`;
      });
      h += '</div>';
    }
    return h;
  }

  function stringView(v, key, scal) {
    const view = v.view;
    const raw = view && view.rawText !== undefined ? view.rawText : unquoteCppString(view ? view.value : v.value);
    const display = view && view.value !== undefined ? view.value : v.value;
    const prev = S.prevLive.has(key) ? S.prevLive.get(key) : null;
    const changed = prev !== null && prev !== (view && view.rawText !== undefined ? view.rawText : display);
    if (!charGrid.has(key)) {
      const title = changed ? ` title="${esc(`原值: ${prev} → ${raw}`)}"` : '';
      return `<div class="strv${changed ? ' ch' : ''}"${title}>${esc(display)}</div>`;
    }
    if (!raw.length) return '<div class="meta">空字符串（length=0）</div>';
    const ptr = ptrsFor(v.name, scal);
    const prevRaw = typeof prev === 'string' ? unquoteCppString(prev) : null;
    const maxShow = Math.min(raw.length, 64);
    let h = '<div class="cells">';
    for (let i = 0; i < maxShow; i++) {
      const ch = raw[i];
      const cellChanged = prevRaw !== null && prevRaw[i] !== ch;
      const p = ptr.get(i) || [];
      h += `<div class="cell char-cell${cellChanged ? ' ch' : ''}" title="[${i}] '${esc(formatCharCell(ch))}' (ASCII ${ch.charCodeAt(0)})${cellChanged && prevRaw[i] !== undefined ? `；原: '${esc(formatCharCell(prevRaw[i]))}'` : ''}"><span class="i">${i}</span><span class="v s">${esc(formatCharCell(ch))}</span><span class="p">${esc(p.join(' '))}</span></div>`;
    }
    h += '</div>';
    if (raw.length > maxShow) h += `<div class="meta">已显示前 ${maxShow} 个字符（共 ${raw.length}）</div>`;
    return h;
  }

  function binaryTreeSVG(items, start, varKey, isHeap, ptrMap) {
    // isHeap=true: 0-indexed (parent=(i-1)>>1); isHeap=false: 1-indexed (root=1, children=2i, 2i+1)
    const nodesData = [];
    if (isHeap) {
      const lim = Math.min(items.length, 31);
      for (let i = 0; i < lim; i++) {
        const c = items[i];
        const diff = isCellChanged(varKey, varKey + '#' + i, c[0], i, 'heap');
        nodesData.push({ slot: i, idx: i, val: c[0], inf: c[2], raw: c[1], ch: diff.ch, old: diff.old, ptrs: [] });
      }
    } else {
      // 1-indexed array tree: slot 0 corresponds to array index 1
      const byIdx = new Map();
      items.forEach((c, i) => byIdx.set(start + i, c));
      for (let idx = 1; idx <= 31; idx++) {
        if (!byIdx.has(idx)) continue;
        const c = byIdx.get(idx);
        const diff = isCellChanged(varKey, varKey + '#' + idx, c[0], idx, 'array');
        nodesData.push({ slot: idx - 1, idx, val: c[0], inf: c[2], raw: c[1], ch: diff.ch, old: diff.old, ptrs: ptrMap ? (ptrMap.get(idx) || []) : [] });
      }
    }
    if (!nodesData.length) return '<div class="meta">当前窗口不包含树根（回到下标 0 或 1 可查看树形结构）。</div>';
    const maxSlot = Math.max(...nodesData.map(n => n.slot));
    const maxL = Math.floor(Math.log2(maxSlot + 1));
    const maxLabel = Math.max(2, ...nodesData.map(n => Math.min(12, String(n.val).length)));
    const nodeW = Math.max(32, Math.min(92, 14 + maxLabel * 6.8));
    const leafSlots = 2 ** maxL;
    const W = Math.max(360, Math.ceil(leafSlots * (nodeW + 8)));
    const rowH = isHeap ? 44 : 52;
    const topY = isHeap ? 18 : 24;
    const bySlot = new Map(nodesData.map(n => [n.slot, n]));
    const at = slot => {
      const l = Math.floor(Math.log2(slot + 1));
      const p = slot - (2 ** l - 1);
      return [(p + 0.5) / (2 ** l) * W, topY + l * rowH];
    };
    let lines = '', nodes = '';
    for (const nd of nodesData) {
      if (nd.slot > 0) {
        const pSlot = (nd.slot - 1) >> 1;
        if (bySlot.has(pSlot)) {
          const [x, y] = at(nd.slot), [px, py] = at(pSlot);
          lines += `<line class="h-l" x1="${px.toFixed(1)}" y1="${(py + 11).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(y - 11).toFixed(1)}"/>`;
        }
      }
    }
    for (const nd of nodesData) {
      const [x, y] = at(nd.slot);
      const rawTxt = String(nd.val);
      const shown = rawTxt.length > 12 ? rawTxt.slice(0, 11) + '…' : rawTxt;
      const w = Math.max(28, Math.min(nodeW, 14 + shown.length * 6.8));
      const cls = `h-n${nd.slot === 0 ? ' top' : ''}${nd.ch ? ' ch' : ''}${nd.ptrs.length ? ' ptr' : ''}`;
      const tips = [`[${nd.idx}] = ${rawTxt}`];
      if (nd.inf) tips.push(`${nd.inf} = ${nd.raw}`);
      if (nd.ch && nd.old != null) tips.push(`原值: ${nd.old} → ${rawTxt}`);
      nodes += `<g class="${cls}"><title>${esc(tips.join('；'))}</title>`;
      if (!isHeap) nodes += `<text class="h-idx" x="${x.toFixed(1)}" y="${(y - 17).toFixed(1)}">[${nd.idx}]</text>`;
      nodes += `<rect x="${(x - w / 2).toFixed(1)}" y="${(y - 11).toFixed(1)}" width="${w.toFixed(1)}" height="22" rx="4"/><text x="${x.toFixed(1)}" y="${y.toFixed(1)}">${esc(shown)}</text>`;
      if (nd.ptrs.length) nodes += `<text class="h-ptr" x="${x.toFixed(1)}" y="${(y + 19).toFixed(1)}">${esc(nd.ptrs.join(' '))}</text>`;
      nodes += '</g>';
    }
    const H = topY + maxL * rowH + (isHeap ? 18 : 28);
    const cls = isHeap ? 'heap' : 'tree';
    const truncated = items.length > 31 ? `<div class="meta">树形视图最多展示前 31 个节点（共 ${items.length} 项）</div>` : '';
    return `<div class="svg-stage"><svg class="${cls}" width="${W}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${isHeap ? '堆的树形结构' : '1-indexed 二叉树结构'}">${lines}${nodes}</svg></div>${truncated}`;
  }

  function listView(v, key, scal) {
    const view = v.view; if (!view || !view.items) return '<div class="meta">（没有内容）</div>';
    if (v.kind === 'bitset') return bitsetView(v, key);
    if (!view.items.length) {
      const start = view.start || 0;
      if (start > 0 && v.size > 0) {
        return `<div class="meta">当前页 [${start}..] 已超出当前长度（size=${v.size}）<button type="button" data-page-zero="${esc(key)}">回到下标 0</button></div>`;
      }
      return `<div class="meta">空${v.kind === 'heap' || v.kind === 'stack' || v.kind === 'queue' ? '（size=0）' : ''}</div>`;
    }
    const ptr = ptrsFor(v.name, scal);
    const start = view.start || 0;
    const end = start + view.items.length - 1;
    if (treeMode.has(key)) {
      let h = binaryTreeSVG(view.items, start, key, false, ptr);
      if (start > 1) h += `<div class="meta"><button type="button" data-page-zero="${esc(key)}">回到下标 0</button></div>`;
      return h;
    }
    const n = nForDim(v.name);
    const big = (v.kind === 'array' || v.kind === 'stdarray') && v.size && n && v.size > n * 2;
    // Value-based set diff: avoid positional flash storm on middle insert
    let setAddedRem = null;
    if (v.kind === 'set' && S.prevKeys.has(key)) {
      const prevCnt = S.prevKeys.get(key);
      const curCnt = new Map();
      for (const c of view.items) curCnt.set(c[0], (curCnt.get(c[0]) || 0) + 1);
      setAddedRem = new Map();
      for (const [val, cnt] of curCnt) {
        const extra = cnt - (prevCnt.get(val) || 0);
        if (extra > 0) setAddedRem.set(val, extra);
      }
    }
    let h = '<div class="cells">';
    view.items.forEach((c, i) => {
      const idx = start + i;
      let forced;
      if (setAddedRem) {
        const rem = setAddedRem.get(c[0]) || 0;
        if (rem > 0) { setAddedRem.set(c[0], rem - 1); forced = { ch: true, old: null, added: true }; }
        else forced = { ch: false, old: null, added: false };
      }
      h += cellHTML(idx, c, key, ptr.get(idx) || [], big && (idx > n), v.kind, forced);
    });
    h += '</div>';
    // Off-page pointer jump badges
    const offPtrs = [];
    for (const [k, names] of ptr) {
      if (k >= 0 && (v.size == null || k < v.size) && (k < start || k > end)) {
        offPtrs.push({ k, names, side: k < start ? 'L' : 'R' });
      }
    }
    if (offPtrs.length) {
      offPtrs.sort((a, b) => a.k - b.k);
      h += '<div class="off-ptrs">' + offPtrs.map(o =>
        `<button type="button" class="off-ptr" data-jump-to="${esc(key)}" data-idx="${o.k}" title="跳转到 ${esc(o.names.join(','))}=${o.k}">${o.side === 'L' ? '◀ ' : ''}${esc(o.names.join(','))}=${o.k}${o.side === 'R' ? ' ▶' : ''}</button>`
      ).join('') + '</div>';
    }
    if (v.kind === 'heap' && view.items.length) {
      if (!start) h += binaryTreeSVG(view.items, 0, key, true, null);
      else h += `<div class="meta">当前页按堆数组下标显示；回到下标 0 可查看堆顶树形图。<button type="button" data-page-zero="${esc(key)}">回到下标 0</button></div>`;
    }
    if (v.kind === 'stack') h += '<div class="meta">右端是栈顶</div>';
    if (v.kind === 'queue') h += '<div class="meta">左端是队头（front），右端是队尾</div>';
    return h;
  }

  function mapView(v, key) {
    const view = v.view; if (!view || !view.entries) return '';
    if (!view.entries.length) {
      if ((view.start || 0) > 0 && v.size > 0) return `<div class="meta">当前页已超出长度 <button type="button" data-page-zero="${esc(key)}">回到下标 0</button></div>`;
      return '<div class="meta">空</div>';
    }
    const prevKeySet = S.prevKeys.get(key);
    const occ = new Map();
    let h = '<table class="kv"><tr><th>键</th><th>值</th></tr>';
    for (const [k, val] of view.entries) {
      const n = occ.get(k) || 0; occ.set(k, n + 1);
      const kk = `${key}#${k}${n ? '@' + n : ''}`;
      const mutated = S.prevLive.size && S.prevLive.has(kk) && S.prevLive.get(kk) !== val;
      const inserted = !mutated && prevKeySet && !prevKeySet.has(kk);
      const ch = mutated || inserted;
      const title = mutated ? ` title="${esc(`原值: ${S.prevLive.get(kk)} → ${val}`)}"` : (inserted ? ' title="本步新增"' : '');
      h += `<tr><td class="k">${esc(k)}</td><td class="v${ch ? ' ch' : ''}"${title}>${esc(val)}</td></tr>`;
    }
    return h + '</table>';
  }

  function fieldsView(v, key) {
    const f = v.view && v.view.fields; if (!f) return '';
    if (!f.length) return '<div class="meta">空</div>';
    return '<table class="kv">' + f.map(([k, val]) => {
      const fk = key + '.' + k;
      const ch = S.prevLive.size && S.prevLive.has(fk) && S.prevLive.get(fk) !== val;
      const title = ch ? ` title="${esc(`原值: ${S.prevLive.get(fk)} → ${val}`)}"` : '';
      return `<tr><td class="k">${esc(k)}</td><td class="v${ch ? ' ch' : ''}"${title}>${esc(val)}</td></tr>`;
    }).join('') + '</table>';
  }

  function inferGridPointers(v, scal, r0, r1, c0, c1) {
    const rowPtrs = new Map(), colPtrs = new Map();
    const hints = (S.live && S.live.pointers && S.live.pointers[v.name]) || [];
    let rName = null, cName = null;
    if (hints.length >= 2) {
      if (scal.has(hints[0])) rName = hints[0];
      if (scal.has(hints[1])) cName = hints[1];
    } else if (hints.length === 1 && scal.has(hints[0])) {
      rName = hints[0];
    }
    if (!rName || !cName) {
      const pairs = [['i', 'j'], ['r', 'c'], ['x', 'y'], ['l', 'r'], ['u', 'v']];
      for (const [a, b] of pairs) {
        if (!rName && !cName && scal.has(a) && scal.has(b)) { rName = a; cName = b; break; }
        if (rName === a && !cName && scal.has(b)) { cName = b; break; }
      }
    }
    if (rName && scal.has(rName)) {
      const val = scal.get(rName);
      if (val >= r0 && val <= r1) rowPtrs.set(val, [rName]);
    }
    if (cName && scal.has(cName)) {
      const val = scal.get(cName);
      if (val >= c0 && val <= c1) colPtrs.set(val, [cName]);
    }
    return { rowPtrs, colPtrs };
  }

  function gridView(v, key, scal) {
    const g = v.view; if (!g || !g.cells) return '';
    const rawRows = g.cells.length;
    const rawCols = Math.max(0, ...g.cells.map(r => r.length));
    if (!rawRows || !rawCols) {
      const backBtn = (g.row > 0 || g.col > 0) ? `<button type="button" data-gpage-zero="${esc(key)}">回到 (0,0)</button>` : '';
      return `<div class="meta">当前窗口（行 ${g.row}，列 ${g.col}）为空；共 ${g.rows ?? '?'} 行。${backBtn}</div>`;
    }
    // Percentile-clamped diverging heatmap
    const nums = [];
    for (const row of g.cells) for (const c of row) if (typeof c[1] === 'number' && Number.isFinite(c[1]) && !c[2]) nums.push(c[1]);
    nums.sort((a, b) => a - b);
    let pLo = Infinity, pHi = -Infinity;
    if (nums.length) {
      const iLo = nums.length >= 8 ? Math.floor(nums.length * 0.05) : 0;
      const iHi = nums.length >= 8 ? Math.ceil(nums.length * 0.95) - 1 : nums.length - 1;
      pLo = nums[iLo]; pHi = nums[Math.max(iLo, iHi)];
      if (pHi === pLo) { pLo = nums[0]; pHi = nums[nums.length - 1]; }
    }
    const hasNeg = pLo < 0 && pHi > 0;
    const negMax = hasNeg ? Math.max(1e-9, Math.abs(pLo)) : 1;
    const posMax = hasNeg ? Math.max(1e-9, pHi) : 1;

    const trans = gridTranspose.has(key);
    const { rowPtrs, colPtrs } = inferGridPointers(v, scal, g.row, g.row + rawRows - 1, g.col, g.col + rawCols - 1);
    const dispRows = trans ? rawCols : rawRows;
    const dispCols = trans ? rawRows : rawCols;

    let h = '<div class="grid-wrap"><table class="grid"><thead><tr><th class="corner">' + (trans ? '列\\行' : '行\\列') + '</th>';
    for (let dc = 0; dc < dispCols; dc++) {
      const origIdx = trans ? (g.row + dc) : (g.col + dc);
      const pts = trans ? rowPtrs.get(origIdx) : colPtrs.get(origIdx);
      h += `<th${pts ? ' class="ptr-h"' : ''}>${origIdx}${pts ? ` (${esc(pts.join(','))})` : ''}</th>`;
    }
    h += '</tr></thead><tbody>';
    for (let dr = 0; dr < dispRows; dr++) {
      const origRowIdx = trans ? (g.col + dr) : (g.row + dr);
      const rPts = trans ? colPtrs.get(origRowIdx) : rowPtrs.get(origRowIdx);
      h += `<tr><th${rPts ? ' class="ptr-h"' : ''}>${origRowIdx}${rPts ? ` (${esc(rPts.join(','))})` : ''}</th>`;
      for (let dc = 0; dc < dispCols; dc++) {
        const ri = trans ? dc : dr, ci = trans ? dr : dc;
        const row = g.cells[ri];
        const c = row && ci < row.length ? row[ci] : null;
        if (!c) { h += '<td class="pad"></td>'; continue; }
        const rr = g.row + ri, cc = g.col + ci;
        const kk = `${key}#${rr},${cc}`;
        const ch = S.prevLive.size && S.prevLive.has(kk) && S.prevLive.get(kk) !== c[0];
        const onR = rowPtrs.has(rr), onC = colPtrs.has(cc);
        const cls = [];
        if (ch) cls.push('ch');
        if (c[2]) cls.push('inf');
        if (onR && onC) cls.push('ptr-cell');
        else if (onR || onC) cls.push('ptr-rc');
        let heatAttr = '';
        if (typeof c[1] === 'number' && Number.isFinite(c[1]) && !c[2] && pHi > pLo) {
          if (hasNeg) {
            if (c[1] < 0) heatAttr = ` data-heat-neg="${(0.10 + Math.min(1, Math.abs(c[1]) / negMax) * 0.34).toFixed(2)}"`;
            else if (c[1] > 0) heatAttr = ` data-heat-pos="${(0.10 + Math.min(1, c[1] / posMax) * 0.36).toFixed(2)}"`;
            else heatAttr = ' data-heat-zero="0.08"';
          } else {
            const t = Math.max(0, Math.min(1, (c[1] - pLo) / (pHi - pLo)));
            heatAttr = ` data-heat="${(0.10 + t * 0.36).toFixed(2)}"`;
          }
        }
        const tips = [`[${rr}][${cc}] = ${c[0]}`];
        if (c[2]) tips.push(c[1] != null ? `${c[2]} = ${c[1]}` : String(c[2]));
        if (ch) tips.push(`原值: ${S.prevLive.get(kk)} → ${c[0]}`);
        h += `<td${cls.length ? ` class="${cls.join(' ')}"` : ''}${heatAttr} title="${esc(tips.join('；'))}">${esc(c[0])}</td>`;
      }
      h += '</tr>';
    }
    h += '</tbody></table></div>';
    h += `<div class="meta">显示第 ${g.row}–${g.row + rawRows - 1} 行、第 ${g.col}–${g.col + rawCols - 1} 列；共 ${g.rows ?? '?'} 行。${hasNeg ? '蓝正橙负，颜色越深绝对值越大。' : '颜色越深数值越大。'}${trans ? '（已转置）' : ''}</div>`;
    return h;
  }

  // ---------------------------------------------------------------- 图视图 v2
  function overlayCandidates(graphKey) {
    if (!S.live || !S.live.vars) return [];
    const priority = /^(dist|dis|d|vis|used|mark|color|col|dfn|low|fa|par|dep|depth|deg|in|indeg|val|w)$/i;
    return S.live.vars
      .filter(v => (v.scope + ':' + v.name) !== graphKey && (v.kind === 'array' || v.kind === 'vector' || v.kind === 'stdarray' || v.kind === 'bitset') && v.shape !== 'grid' && v.shape !== 'adj')
      .sort((a, b) => (priority.test(b.name) ? 1 : 0) - (priority.test(a.name) ? 1 : 0));
  }

  function resolveOverlayValues(ovKey, nodeList) {
    if (!ovKey || !S.live) return null;
    const ovVar = findVar(ovKey);
    if (!ovVar) return null;
    const map = new Map();
    const cached = overlayCache.get(ovKey);
    const items = (cached && cached.stopSeq === S.lastStopSeq) ? cached.items : (ovVar.view && ovVar.view.items);
    const start = (cached && cached.stopSeq === S.lastStopSeq) ? cached.start : ((ovVar.view && ovVar.view.start) || 0);
    if (items) {
      items.forEach((c, i) => map.set(start + i, c));
    }
    const maxNode = nodeList.length ? Math.max(...nodeList) : 0;
    const minNode = nodeList.length ? Math.min(...nodeList) : 0;
    const needMax = ovVar.size != null ? Math.min(maxNode, ovVar.size - 1) : maxNode;
    const covered = items && start <= minNode && (start + items.length) > needMax;
    if (!covered && needMax >= 0 && (ovVar.size == null || ovVar.size > 0)) {
      const reqId = `${ovKey}@${S.lastStopSeq}`;
      if (!overlayRequested.has(reqId)) {
        overlayRequested.add(reqId);
        const count = Math.min(64, Math.max(needMax + 1, 16));
        send({ type: 'overlayFetch', key: ovKey, scope: ovVar.scope, name: ovVar.name, start: 0, count });
      }
    }
    return { name: ovVar.name, map };
  }

  function computeGraphPositions(key, layout, list, edges, base, scal, nHint) {
    const cacheKey = `${key}|${layout}`;
    if (layout === 'tree') {
      const adj = new Map(list.map(u => [u, []]));
      for (const e of edges) {
        if (e.u !== e.v) { adj.get(e.u).push(e.v); adj.get(e.v).push(e.u); }
      }
      let root = list[0];
      for (const rn of ['root', 'rt', 's', 'S']) {
        if (scal.has(rn) && adj.has(scal.get(rn))) { root = scal.get(rn); break; }
      }
      if (adj.has(base) && root === list[0] && !['root', 'rt', 's', 'S'].some(rn => scal.has(rn) && adj.has(scal.get(rn)))) {
        root = base;
      }
      const depth = new Map(), layers = [];
      const bfs = startNode => {
        const q = [startNode];
        depth.set(startNode, 0);
        for (let qi = 0; qi < q.length; qi++) {
          const u = q[qi], d = depth.get(u);
          if (!layers[d]) layers[d] = [];
          layers[d].push(u);
          for (const w of adj.get(u)) if (!depth.has(w)) { depth.set(w, d + 1); q.push(w); }
        }
      };
      bfs(root);
      for (const u of list) if (!depth.has(u)) bfs(u);
      const maxLayer = Math.max(1, ...layers.map(l => l.length));
      const W = Math.max(420, maxLayer * 68 + 40);
      const H = Math.max(230, layers.length * 68 + 44);
      const pos = new Map();
      layers.forEach((layer, d) => {
        const y = 34 + d * 68;
        layer.forEach((u, i) => pos.set(u, [((i + 0.5) / layer.length) * (W - 40) + 20, y]));
      });
      graphCoords.set(cacheKey, { W, H, pos });
      return { W, H, pos };
    }
    // Circle layout with stable cached coordinates
    let cached = graphCoords.get(cacheKey);
    const cap = Math.max(list.length, nHint ? Math.min(nHint, 40) : 0, cached ? cached.cap : 0);
    const W = 440, H = cap <= 8 ? 250 : 340, R = Math.min(W, H) / 2 - 34;
    if (!cached || cached.cap < cap) {
      const pos = new Map();
      const ordered = [...new Set([...(cached ? cached.pos.keys() : []), ...list])].sort((a, b) => a - b);
      const total = Math.max(cap, ordered.length, 1);
      ordered.forEach((u, i) => {
        const a = -Math.PI / 2 + (i / total) * Math.PI * 2;
        pos.set(u, [W / 2 + R * Math.cos(a), H / 2 + R * Math.sin(a)]);
      });
      cached = { W, H, cap: total, pos };
      graphCoords.set(cacheKey, cached);
    } else {
      const pos = cached.pos;
      let nextSlot = pos.size;
      for (const u of list) {
        if (!pos.has(u)) {
          const a = -Math.PI / 2 + (nextSlot++ / Math.max(cached.cap, pos.size + 1)) * Math.PI * 2;
          pos.set(u, [cached.W / 2 + R * Math.cos(a), cached.H / 2 + R * Math.sin(a)]);
        }
      }
    }
    return { W: cached.W, H: cached.H, pos: cached.pos };
  }

  function graphView(v, key, scal) {
    const g = v.view; if (!g || !g.rows) return '';
    const n = nForDim(v.name);
    const nodes = new Set();
    g.rows.forEach((es, i) => {
      const u = (g.start || 0) + i;
      if (es.length) nodes.add(u);
      for (const e of es) nodes.add(e[0]);
    });
    // Infer 0- vs 1-indexed accurately
    let base = 1;
    if (v.indexBase === 0 || v.indexBase === 1) base = v.indexBase;
    else if (nodes.has(0) || ((g.start || 0) === 0 && g.rows[0] && g.rows[0].length > 0) || (n && v.size === n && !nodes.has(n))) base = 0;
    if (n) {
      const lim = Math.min(n, 40);
      for (let i = base; i < base + lim; i++) nodes.add(i);
    }
    const list = [...nodes].filter(x => Number.isInteger(x) && x >= 0).sort((a, b) => a - b).slice(0, 40);
    if (!list.length) return '<div class="meta">还没有边</div>';

    const nodeSet = new Set(list);
    const rawEdges = [];
    g.rows.forEach((es, i) => {
      const u = (g.start || 0) + i;
      if (!nodeSet.has(u)) return;
      for (const e of es) if (nodeSet.has(e[0])) rawEdges.push({ u, v: e[0], w: e[1] });
    });

    // Detect symmetric undirected graph in 'auto' mode
    const dirPref = graphDirected.get(key) || 'auto';
    let isUndirected = dirPref === 'undirected';
    if (dirPref === 'auto' && rawEdges.length > 0) {
      const sigs = new Map();
      for (const e of rawEdges) {
        if (e.u === e.v) continue;
        const k = `${e.u}->${e.v}:${e.w ?? ''}`;
        sigs.set(k, (sigs.get(k) || 0) + 1);
      }
      isUndirected = sigs.size > 0;
      for (const [k, cnt] of sigs) {
        const [uv, w] = k.split(':');
        const [a, b] = uv.split('->');
        if (sigs.get(`${b}->${a}:${w}`) !== cnt) { isUndirected = false; break; }
      }
    }

    const drawEdges = [];
    if (isUndirected) {
      const seen = new Map();
      for (const e of rawEdges) {
        if (e.u === e.v) { drawEdges.push({ ...e, directed: false }); continue; }
        const lo = Math.min(e.u, e.v), hi = Math.max(e.u, e.v);
        const rk = `${lo}-${hi}:${e.w ?? ''}`;
        if (e.u < e.v) {
          seen.set(rk, (seen.get(rk) || 0) + 1);
          drawEdges.push({ u: lo, v: hi, w: e.w, directed: false });
        } else if (!seen.get(rk)) {
          drawEdges.push({ u: lo, v: hi, w: e.w, directed: false });
        } else {
          seen.set(rk, seen.get(rk) - 1);
        }
      }
    } else {
      for (const e of rawEdges) drawEdges.push({ ...e, directed: true });
    }

    const layout = graphLayout.get(key) || 'circle';
    const { W, H, pos } = computeGraphPositions(key, layout, list, drawEdges, base, scal, n);
    const ptr = ptrsFor(v.name, scal);
    const uVal = scal.get('u'), vVal = scal.get('v');
    const prevEdges = S.prevKeys.get(key);
    const mid = 'g' + (++graphSvgSeq);

    // Group edges for self-loop / parallel / bidirectional curving
    const pairGroups = new Map();
    const hasReverse = new Set(drawEdges.filter(e => e.directed && e.u !== e.v).map(e => `${e.u}->${e.v}`));
    for (const e of drawEdges) {
      const gk = e.u === e.v ? `loop:${e.u}` : (e.directed ? `${e.u}->${e.v}` : `${Math.min(e.u, e.v)}-${Math.max(e.u, e.v)}`);
      (pairGroups.get(gk) || pairGroups.set(gk, []).get(gk)).push(e);
    }

    let E = '', L = '', N = '';
    const cx = W / 2, cy = H / 2;
    for (const [gk, grp] of pairGroups) {
      grp.forEach((e, idx) => {
        const [x1, y1] = pos.get(e.u), [x2, y2] = pos.get(e.v);
        const on = e.directed
          ? (e.u === uVal && e.v === vVal)
          : ((e.u === uVal && e.v === vVal) || (e.u === vVal && e.v === uVal));
        const isNew = prevEdges && !prevEdges.has(`${e.u}->${e.v}:${e.w ?? ''}`);
        const cls = `g-e${on ? ' on' : (isNew ? ' new-e' : '')}`;
        const mEnd = e.directed ? ` marker-end="url(#${mid}-ah${on ? '2' : ''})"` : '';

        if (e.u === e.v) {
          // Outward curved Bézier self-loop
          const dx = x1 - cx, dy = y1 - cy, d = Math.hypot(dx, dy) || 1;
          const ox = dx / d, oy = dy / d, px = -oy, py = ox;
          const spread = 24 + idx * 14, reach = 34 + idx * 12;
          const sx = x1 + ox * 10 + px * 8, sy = y1 + oy * 10 + py * 8;
          const ex = x1 + ox * 10 - px * 8, ey = y1 + oy * 10 - py * 8;
          const c1x = x1 + ox * reach + px * spread, c1y = y1 + oy * reach + py * spread;
          const c2x = x1 + ox * reach - px * spread, c2y = y1 + oy * reach - py * spread;
          E += `<path class="${cls}" d="M${sx.toFixed(1)},${sy.toFixed(1)} C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}"${mEnd}/>`;
          if (e.w !== undefined && e.w !== null) {
            const lx = x1 + ox * (reach + 4), ly = y1 + oy * (reach + 4);
            L += `<text class="g-w" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}">${esc(e.w)}</text>`;
          }
          return;
        }
        const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
        const nx = -uy, ny = ux;
        const bi = e.directed && hasReverse.has(`${e.v}->${e.u}`);
        let bend = 0;
        if (grp.length > 1) bend = (idx - (grp.length - 1) / 2) * 22 + (bi ? 14 : 0);
        else if (bi) bend = 16;

        if (Math.abs(bend) < 1) {
          const sx = x1 + ux * 14, sy = y1 + uy * 14;
          const ex = x2 - ux * (e.directed ? 16 : 14), ey = y2 - uy * (e.directed ? 16 : 14);
          E += `<line class="${cls}" x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}"${mEnd}/>`;
          if (e.w !== undefined && e.w !== null) {
            L += `<text class="g-w" x="${((x1 + x2) / 2 + nx * 10).toFixed(1)}" y="${((y1 + y2) / 2 + ny * 10).toFixed(1)}">${esc(e.w)}</text>`;
          }
        } else {
          const mx = (x1 + x2) / 2 + nx * bend, my = (y1 + y2) / 2 + ny * bend;
          const sdx = mx - x1, sdy = my - y1, sl = Math.hypot(sdx, sdy) || 1;
          const edx = x2 - mx, edy = y2 - my, el = Math.hypot(edx, edy) || 1;
          const sx = x1 + (sdx / sl) * 14, sy = y1 + (sdy / sl) * 14;
          const ex = x2 - (edx / el) * (e.directed ? 16 : 14), ey = y2 - (edy / el) * (e.directed ? 16 : 14);
          E += `<path class="${cls}" d="M${sx.toFixed(1)},${sy.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}"${mEnd}/>`;
          if (e.w !== undefined && e.w !== null) {
            const lx = 0.25 * sx + 0.5 * mx + 0.25 * ex + nx * (bend > 0 ? 7 : -7);
            const ly = 0.25 * sy + 0.5 * my + 0.25 * ey + ny * (bend > 0 ? 7 : -7);
            L += `<text class="g-w" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}">${esc(e.w)}</text>`;
          }
        }
      });
    }

    // Node overlays
    const ovKey = graphOverlay.get(key) || '';
    const ov = resolveOverlayValues(ovKey, list);
    for (const u of list) {
      const [x, y] = pos.get(u);
      const p = ptr.get(u) || [];
      let ovCls = '', ovText = '', ovTitle = '';
      if (ov && ov.map.has(u)) {
        const c = ov.map.get(u);
        const valStr = c[0];
        ovText = valStr.length > 8 ? valStr.slice(0, 7) + '…' : valStr;
        ovTitle = `；${ov.name}[${u}]=${valStr}`;
        if (c[2]) ovCls = ' ov-inf';
        else if (valStr === 'true' || (c[1] === 1 && /vis|used|mark/i.test(ov.name))) ovCls = ' ov-vis';
        else if (typeof c[1] === 'number' && c[1] > 0) ovCls = ` ov-c${((Math.abs(Math.trunc(c[1])) - 1) % 4) + 1}`;
      }
      N += `<g class="g-n${p.length ? ' ptr' : ''}${ovCls}"><title>节点 ${u}${ovTitle}${p.length ? `；指针: ${p.join(', ')}` : ''}</title><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="13"/><text x="${x.toFixed(1)}" y="${y.toFixed(1)}">${u}</text>${ovText ? `<text class="ov-lbl" x="${x.toFixed(1)}" y="${(y - 20).toFixed(1)}">${esc(ovText)}</text>` : ''}${p.length ? `<text class="lbl" x="${x.toFixed(1)}" y="${(y + 23).toFixed(1)}">${esc(p.join(' '))}</text>` : ''}</g>`;
    }

    const vb = graphViewBox.get(key) || { zoom: 1, tx: 0, ty: 0 };
    const vw = W / vb.zoom, vh = H / vb.zoom;
    const vx = (W - vw) / 2 + vb.tx, vy = (H - vh) / 2 + vb.ty;
    return `<div class="svg-stage"><svg class="graph" data-gsvg="${esc(key)}" data-gw="${W}" data-gh="${H}" viewBox="${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}" role="img" aria-label="邻接表画成的图"><defs>
      <marker id="${mid}-ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--mute)"/></marker>
      <marker id="${mid}-ah2" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--chg)"/></marker></defs>${E}${L}${N}</svg></div>
      <div class="meta">画出了 ${list.length} 个点（${base}-indexed，${isUndirected ? '无向' : '有向'}，${layout === 'tree' ? '分层树' : '环形'}，最多 40 点）。当前 u→v 边高亮。${ov ? `叠加：${esc(ov.name)}[u]` : ''}</div>`;
  }

  // ---------------------------------------------------------------- 卡片 HTML
  function cardHTML(v, scal) {
    const key = v.scope + ':' + v.name;
    const shape = v.viewShape || 'list';
    const canGrid = v.shape === 'grid';
    const canAdj = v.shape === 'adj' || v.shape2 === 'adj';
    const canTree1D = shape === 'list' && (v.kind === 'array' || v.kind === 'vector' || v.kind === 'stdarray') && (v.size == null || v.size >= 2);
    const isCollapsed = cardCollapsed.has(key);
    const isPinned = pinnedCards.has(key);
    let ctl = '';
    if (canGrid || canAdj) {
      ctl += `<button type="button" data-shape="list" data-key="${esc(key)}" class="${shape === 'list' ? 'on' : ''}" aria-pressed="${shape === 'list'}">列表</button>`;
      if (canGrid) ctl += `<button type="button" data-shape="grid" data-key="${esc(key)}" class="${shape === 'grid' ? 'on' : ''}" aria-pressed="${shape === 'grid'}">网格</button>`;
      if (canAdj) ctl += `<button type="button" data-shape="adj" data-key="${esc(key)}" class="${shape === 'adj' ? 'on' : ''}" aria-pressed="${shape === 'adj'}">图</button>`;
    }
    if (canTree1D) {
      const on = treeMode.has(key);
      ctl += `<button type="button" data-tree1d="${esc(key)}" class="${on ? 'on' : ''}" aria-pressed="${on}" title="按 1-indexed 完全二叉树/线段树展示 tr[1..n]">树(1-idx)</button>`;
    }
    if (v.kind === 'string') {
      const on = charGrid.has(key);
      ctl += `<button type="button" data-chargrid="${esc(key)}" class="${on ? 'on' : ''}" aria-pressed="${on}" title="切换字符下标格子（适合 KMP/Z/Manacher）">字符格</button>`;
    }
    const view = v.view;
    const pageable = view && (view.items || view.entries) && v.size;
    if (shape === 'grid' && view) {
      const rawRows = (view.cells || []).length;
      const rawCols = Math.max(0, ...(view.cells || []).map(r => r.length));
      const totalRows = view.rows ?? (view.row + rawRows);
      const maxRowLen = Math.max(0, ...(view.rowLens || (view.cells || []).map(r => r.length)));
      const upDis = (view.row || 0) <= 0;
      const leftDis = (view.col || 0) <= 0;
      const downDis = rawRows === 0 || (view.row + rawRows >= totalRows);
      const rightDis = rawCols === 0 || (maxRowLen > 0 && view.col + rawCols >= maxRowLen);
      const tOn = gridTranspose.has(key);
      ctl += `<button type="button" data-gtrans="${esc(key)}" class="${tOn ? 'on' : ''}" aria-pressed="${tOn}" title="转置行列显示" aria-label="转置网格">T</button>`;
      ctl += `<button type="button" data-gpage="${esc(key)}" data-dr="-10" data-dc="0" ${upDis ? 'disabled' : ''} title="上移 10 行" aria-label="上移 10 行">↑</button>`;
      ctl += `<button type="button" data-gpage="${esc(key)}" data-dr="10" data-dc="0" ${downDis ? 'disabled' : ''} title="下移 10 行" aria-label="下移 10 行">↓</button>`;
      ctl += `<button type="button" data-gpage="${esc(key)}" data-dr="0" data-dc="-10" ${leftDis ? 'disabled' : ''} title="左移 10 列" aria-label="左移 10 列">←</button>`;
      ctl += `<button type="button" data-gpage="${esc(key)}" data-dr="0" data-dc="10" ${rightDis ? 'disabled' : ''} title="右移 10 列" aria-label="右移 10 列">→</button>`;
      ctl += `<input data-gjump="${esc(key)}" placeholder="行,列" title="输入 行,列（可用变量名如 i,j）后按 Enter 跳转" aria-label="${esc(v.name)} 跳转到行列">`;
    } else if (shape === 'adj' && view) {
      const lay = graphLayout.get(key) || 'circle';
      const dir = graphDirected.get(key) || 'auto';
      ctl += `<button type="button" data-glayout="${esc(key)}" data-val="${lay === 'tree' ? 'circle' : 'tree'}" class="${lay === 'tree' ? 'on' : ''}" aria-pressed="${lay === 'tree'}" title="切换环形/BFS分层树布局">${lay === 'tree' ? '分层树' : '环形'}</button>`;
      ctl += `<button type="button" data-gdir="${esc(key)}" title="切换有向/无向边模式">${dir === 'directed' ? '有向' : dir === 'undirected' ? '无向' : '自动边'}</button>`;
      const cands = overlayCandidates(key);
      if (cands.length) {
        const curOv = graphOverlay.get(key) || '';
        ctl += `<select data-goverlay="${esc(key)}" title="叠加 1D 数组值到图节点（如 dist/vis/color）" aria-label="${esc(v.name)} 节点叠加数组"><option value="">无叠加</option>${cands.map(c => {
          const ck = c.scope + ':' + c.name;
          return `<option value="${esc(ck)}"${ck === curOv ? ' selected' : ''}>${esc(c.name)}[u]</option>`;
        }).join('')}</select>`;
      }
      ctl += `<button type="button" data-gzoom="${esc(key)}" data-dz="1.25" title="放大图" aria-label="放大图">+</button>`;
      ctl += `<button type="button" data-gzoom="${esc(key)}" data-dz="0.8" title="缩小图" aria-label="缩小图">−</button>`;
      ctl += `<button type="button" data-gzoom="${esc(key)}" data-dz="0" title="重置图缩放平移" aria-label="重置图视图">1:1</button>`;
    } else if (pageable) {
      const st = view.start || 0;
      const count = S.pageSize;
      if (v.size > count || st > 0) {
        ctl += `<button type="button" data-page="${esc(key)}" data-dir="-1" ${st === 0 ? 'disabled' : ''} title="前 ${count} 项" aria-label="前 ${count} 项">◀</button>`;
        ctl += `<button type="button" data-page="${esc(key)}" data-dir="1" ${st + count >= v.size ? 'disabled' : ''} title="后 ${count} 项" aria-label="后 ${count} 项">▶</button>`;
        const ph = v.kind === 'map' ? '偏移下标' : '跳到下标';
        ctl += `<input data-jump="${esc(key)}" placeholder="${ph}" title="输入下标或变量名(如 u/n)后按 Enter；下标从 0 开始" aria-label="${esc(v.name)} ${ph}">`;
      }
    }
    ctl += `<button type="button" class="ghost${isPinned ? ' on' : ''}" data-pin="${esc(key)}" aria-pressed="${isPinned}" title="${isPinned ? '取消置顶' : '置顶此卡片'}" aria-label="${esc(v.name)} 置顶">★</button>`;
    ctl += `<button type="button" class="ghost" data-card-fold="${esc(key)}" aria-expanded="${!isCollapsed}" title="${isCollapsed ? '展开卡片' : '折叠卡片'}" aria-label="${esc(v.name)} ${isCollapsed ? '展开' : '折叠'}">${isCollapsed ? '▸' : '▾'}</button>`;

    let badge = '';
    if (v.kind === 'heap') {
      const isMin = v.heapOrder === 'min' || (!v.heapOrder && /greater\s*</.test(v.type || ''));
      badge = `<span class="badge" title="${isMin ? '小根堆（堆顶最小）' : '大根堆（堆顶最大）'}">${isMin ? '小根堆' : '大根堆'}</span>`;
    }
    let body = '';
    if (!isCollapsed) {
      if (v.viewError) body = `<div class="meta">读取失败：${esc(v.viewError)}</div>`;
      else if (shape === 'grid') body = gridView(v, key, scal);
      else if (shape === 'adj') body = graphView(v, key, scal);
      else if (v.kind === 'map') body = mapView(v, key);
      else if (v.kind === 'string') body = stringView(v, key, scal);
      else if (v.kind === 'struct' || v.kind === 'pair' || v.kind === 'tuple') body = fieldsView(v, key);
      else if (v.kind === 'pointer') body = view && view.fields ? fieldsView(v, key) : (view && view.items ? listView(v, key, scal) : `<div class="mono">${esc(v.value)}</div>`);
      else body = listView(v, key, scal);
    }
    let meta = '';
    if (!isCollapsed && pageable && shape === 'list') {
      const st = view.start || 0, cnt = (view.items || view.entries).length;
      if (cnt > 0) {
        meta = `<div class="meta">显示 [${st}..${st + cnt - 1}]，共 ${Number(v.size).toLocaleString()} 项${v.kind === 'heap' ? '，按底层堆数组顺序，[0] 是堆顶' : ''}</div>`;
      }
    }
    return `<div class="card${isCollapsed ? ' collapsed' : ''}${isPinned ? ' pinned' : ''}" data-card="${esc(key)}"><div class="card-h"><span class="n">${esc(v.name)}</span>${badge}<span class="t" title="${esc(v.type)}">${esc(v.type)}${v.size != null ? `，size=${Number(v.size).toLocaleString()}` : ''}${v.ptrAddr ? ` · ${esc(v.ptrAddr)}` : ''}</span><span class="ctl">${ctl}</span></div><div class="card-b">${body}${meta}</div></div>`;
  }

  // ---------------------------------------------------------------- CSSOM & 增量 UI 上下文
  function applyVisualStyles(el) {
    // Strict CSP: CSSOM properties only, zero inline style attributes
    for (const cell of el.querySelectorAll('[data-heat]')) {
      cell.style.backgroundColor = `rgba(55,148,255,${Number(cell.dataset.heat)})`;
    }
    for (const cell of el.querySelectorAll('[data-heat-pos]')) {
      cell.style.backgroundColor = `rgba(55,148,255,${Number(cell.dataset.heatPos)})`;
    }
    for (const cell of el.querySelectorAll('[data-heat-neg]')) {
      cell.style.backgroundColor = `rgba(217,119,60,${Number(cell.dataset.heatNeg)})`;
    }
    for (const cell of el.querySelectorAll('[data-heat-zero]')) {
      cell.style.backgroundColor = `rgba(128,128,128,${Number(cell.dataset.heatZero)})`;
    }
  }

  function captureUIContext(root) {
    const ctx = {
      scrollTop: root.scrollTop,
      cardScroll: new Map(),
      gridScroll: new Map(),
      focus: null,
    };
    for (const c of root.querySelectorAll('[data-card]')) {
      const k = c.dataset.card;
      const b = c.querySelector('.card-b');
      if (b && b.scrollLeft) ctx.cardScroll.set(k, b.scrollLeft);
      const gw = c.querySelector('.grid-wrap');
      if (gw && (gw.scrollTop || gw.scrollLeft)) ctx.gridScroll.set(k, [gw.scrollTop, gw.scrollLeft]);
    }
    const ae = document.activeElement;
    if (ae && root.contains(ae)) {
      const card = ae.closest('[data-card]');
      const ck = card ? card.dataset.card : null;
      if (ae.dataset.page && ck) ctx.focus = { sel: `[data-page="${CSS.escape(ae.dataset.page)}"][data-dir="${CSS.escape(ae.dataset.dir)}"]` };
      else if (ae.dataset.gpage && ck) ctx.focus = { sel: `[data-gpage="${CSS.escape(ae.dataset.gpage)}"][data-dr="${CSS.escape(ae.dataset.dr)}"][data-dc="${CSS.escape(ae.dataset.dc)}"]` };
      else if (ae.dataset.shape && ck) ctx.focus = { sel: `[data-shape="${CSS.escape(ae.dataset.shape)}"][data-key="${CSS.escape(ae.dataset.key)}"]` };
      else if (ae.dataset.jump) ctx.focus = { sel: `[data-jump="${CSS.escape(ae.dataset.jump)}"]`, val: ae.value, s: ae.selectionStart, e: ae.selectionEnd };
      else if (ae.dataset.gjump) ctx.focus = { sel: `[data-gjump="${CSS.escape(ae.dataset.gjump)}"]`, val: ae.value, s: ae.selectionStart, e: ae.selectionEnd };
      else if (ae.dataset.goverlay) ctx.focus = { sel: `[data-goverlay="${CSS.escape(ae.dataset.goverlay)}"]` };
      else if (ae.dataset.tree1d) ctx.focus = { sel: `[data-tree1d="${CSS.escape(ae.dataset.tree1d)}"]` };
      else if (ae.dataset.chargrid) ctx.focus = { sel: `[data-chargrid="${CSS.escape(ae.dataset.chargrid)}"]` };
    }
    return ctx;
  }

  function restoreUIContext(root, ctx) {
    if (!ctx) return;
    root.scrollTop = ctx.scrollTop;
    for (const [k, sl] of ctx.cardScroll) {
      const b = root.querySelector(`[data-card="${CSS.escape(k)}"] .card-b`);
      if (b) b.scrollLeft = sl;
    }
    for (const [k, [st, sl]] of ctx.gridScroll) {
      const gw = root.querySelector(`[data-card="${CSS.escape(k)}"] .grid-wrap`);
      if (gw) { gw.scrollTop = st; gw.scrollLeft = sl; }
    }
    if (ctx.focus) {
      const el = root.querySelector(ctx.focus.sel);
      if (el && !el.disabled) {
        if (ctx.focus.val !== undefined && el.tagName === 'INPUT') {
          el.value = ctx.focus.val;
          try { el.setSelectionRange(ctx.focus.s ?? el.value.length, ctx.focus.e ?? el.value.length); } catch { /* ignore */ }
        }
        try { el.focus({ preventScroll: true }); } catch { el.focus(); }
      }
    }
  }

  // 分组 HTML（支持折叠时惰性渲染）
  const lazyGroupBuilders = new Map();
  function groupHTML(key, title, count, contentOrFn, className = 'value-group') {
    if (!count) return '';
    const isClosed = collapsed.has(key);
    let body = '';
    if (typeof contentOrFn === 'function') {
      if (isClosed) lazyGroupBuilders.set(key, contentOrFn);
      else body = contentOrFn();
    } else {
      body = contentOrFn;
    }
    return `<details class="${className}" data-collapse="${esc(key)}"${isClosed ? ' data-lazy="1"' : ' open'}><summary>${esc(title)}<span class="group-count">${count}</span></summary><div class="group-body">${body}</div></details>`;
  }

  $('#vars').addEventListener('toggle', e => {
    const det = e.target;
    const key = det.dataset && det.dataset.collapse;
    if (!key) return;
    if (det.open) {
      collapsed.delete(key);
      if (det.dataset.lazy === '1') {
        delete det.dataset.lazy;
        const fn = lazyGroupBuilders.get(key);
        const body = det.querySelector(':scope > .group-body');
        if (fn && body && !body.innerHTML) {
          body.innerHTML = fn();
          applyVisualStyles(body);
        }
      }
    } else {
      collapsed.add(key);
    }
    persistState();
  }, true);

  function sortPinned(list) {
    if (!pinnedCards.size) return list;
    return [...list].sort((a, b) => (pinnedCards.has(b.scope + ':' + b.name) ? 1 : 0) - (pinnedCards.has(a.scope + ':' + a.name) ? 1 : 0));
  }

  function renderSingleCard(key) {
    const v = findVar(key);
    const el = $('#vars');
    const existing = el.querySelector(`[data-card="${CSS.escape(key)}"]`);
    if (!v || !existing) { renderLive(); return; }
    const ctx = captureUIContext(el);
    const tmp = document.createElement('div');
    tmp.innerHTML = cardHTML(v, scalarValues());
    const fresh = tmp.firstElementChild;
    existing.replaceWith(fresh);
    applyVisualStyles(fresh);
    restoreUIContext(el, ctx);
  }

  function renderLive() {
    const el = $('#vars');
    const L = S.live;
    lazyGroupBuilders.clear();
    if (!L || !L.frame) {
      el.innerHTML = S.trace ? '' : `<div class="empty">打开 C/C++ 文件，点「编译并调试」或「全测」。<br>暂停后查看变量；用「录制轨迹」回看执行过程。<br>首次优先使用 CPH 样例，可点「输入」切换。</div>`;
      if (S.trace) renderTraceState();
      renderChips();
      return;
    }
    const ctx = captureUIContext(el);
    const scal = scalarValues();
    const chip = v => {
      const key = v.scope + ':' + v.name;
      const prevVal = S.prevLive.has(key) ? S.prevLive.get(key) : null;
      const ch = S.prevLive.size && prevVal !== null && prevVal !== v.value;
      const isInt = v.kind === 'scalar' && !v.inf && /^-?\d+$/.test(String(v.value ?? '').trim());
      const bin = isInt && (showAllBin || scalarBin.has(key)) ? formatBin(v.value) : '';
      const tips = [v.type];
      if (v.inf) tips.push(`${v.inf} = ${v.raw}`);
      if (ch) tips.push(`原值: ${prevVal} → ${v.value}`);
      if (isInt) tips.push('点击切换二进制显示');
      return `<span class="sc${ch ? ' ch' : ''}${isInt ? ' sc-btn' : ''}"${isInt ? ` data-bin-toggle="${esc(key)}" tabindex="0" role="button"` : ''} title="${esc(tips.filter(Boolean).join('，'))}">${v.arg ? '<span class="arg-tag">形参</span>' : ''}<span class="n">${esc(v.name)}</span> = <span class="v${v.inf ? ' inf' : ''}">${esc(v.value)}</span>${bin ? `<span class="bin-v">${esc(bin)}</span>` : ''}</span>`;
    };
    const isChip = v => v.kind === 'scalar' || (v.kind === 'pointer' && (!v.view || (!v.view.fields && !v.view.items)));
    const stlKinds = new Set(['vector', 'stdarray', 'seq', 'set', 'map', 'heap', 'stack', 'queue', 'string', 'pair', 'tuple', 'bitset']);
    let h = `<div class="grp"><span>停在 <span class="mono">${esc(L.frame.func)}()</span> <button type="button" class="line-link" data-open-line="${Number(L.frame.line)}" title="在编辑器定位到第 ${Number(L.frame.line)} 行">第 ${Number(L.frame.line)} 行</button></span><span class="grp-tools"><button type="button" data-all-bin class="${showAllBin ? 'on' : ''}" aria-pressed="${showAllBin}" title="所有整数标量显示二进制与 popcount（适合状压 DP）">0b</button></span></div>`;
    for (const scope of ['local', 'global']) {
      const vars = L.vars.filter(v => v.scope === scope);
      const scalars = vars.filter(isChip);
      const arrays = sortPinned(vars.filter(v => v.kind === 'array'));
      const stl = sortPinned(vars.filter(v => stlKinds.has(v.kind)));
      const other = sortPinned(vars.filter(v => !isChip(v) && v.kind !== 'array' && !stlKinds.has(v.kind)));
      const buildScope = () => {
        let body = groupHTML(scope + ':scalars', '标量与指针', scalars.length, () => `<div class="scalars">${scalars.map(chip).join('')}</div>`);
        body += groupHTML(scope + ':arrays', '原生数组', arrays.length, () => arrays.map(v => cardHTML(v, scal)).join(''));
        body += groupHTML(scope + ':stl', 'STL 容器与对象', stl.length, () => stl.map(v => cardHTML(v, scal)).join(''));
        body += groupHTML(scope + ':objects', '结构体与其他对象', other.length, () => other.map(v => cardHTML(v, scal)).join(''));
        return body;
      };
      h += groupHTML('scope:' + scope, scope === 'local' ? `局部变量 · ${L.frame.func}() 当前栈帧` : '全局变量', vars.length, buildScope, 'scope-group');
    }
    el.innerHTML = h;
    applyVisualStyles(el);
    restoreUIContext(el, ctx);
    renderChips();
  }

  // ---------------------------------------------------------------- #vars 交互委托
  let panState = null;
  $('#vars').addEventListener('pointerdown', e => {
    const svg = e.target.closest('svg.graph');
    if (!svg || e.button !== 0) return;
    const key = svg.dataset.gsvg;
    const vb = graphViewBox.get(key) || { zoom: 1, tx: 0, ty: 0 };
    panState = { key, svg, sx: e.clientX, sy: e.clientY, tx: vb.tx, ty: vb.ty, zoom: vb.zoom, W: Number(svg.dataset.gw) || 440, H: Number(svg.dataset.gh) || 320 };
    svg.classList.add('panning');
    try { svg.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  $('#vars').addEventListener('pointermove', e => {
    if (!panState) return;
    const r = panState.svg.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const vw = panState.W / panState.zoom, vh = panState.H / panState.zoom;
    const dx = (e.clientX - panState.sx) * (vw / r.width);
    const dy = (e.clientY - panState.sy) * (vh / r.height);
    const next = { zoom: panState.zoom, tx: panState.tx - dx, ty: panState.ty - dy };
    graphViewBox.set(panState.key, next);
    const vx = (panState.W - vw) / 2 + next.tx, vy = (panState.H - vh) / 2 + next.ty;
    panState.svg.setAttribute('viewBox', `${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`);
  });
  const endPan = () => { if (panState) { panState.svg.classList.remove('panning'); panState = null; } };
  $('#vars').addEventListener('pointerup', endPan);
  $('#vars').addEventListener('pointercancel', endPan);

  $('#vars').addEventListener('change', e => {
    const sel = e.target.closest('select[data-goverlay]');
    if (!sel) return;
    const key = sel.dataset.goverlay;
    if (sel.value) graphOverlay.set(key, sel.value);
    else graphOverlay.delete(key);
    persistState();
    renderSingleCard(key);
  });

  $('#vars').addEventListener('click', e => {
    const ol = e.target.closest('[data-open-line]');
    if (ol) { send({ type: 'openLine', line: Number(ol.dataset.openLine) }); return; }
    if (e.target.closest('[data-all-bin]')) { showAllBin = !showAllBin; persistState(); renderLive(); return; }
    const bt = e.target.closest('[data-bin-toggle]');
    if (bt) {
      const k = bt.dataset.binToggle;
      if (scalarBin.has(k)) scalarBin.delete(k); else scalarBin.add(k);
      persistState();
      renderLive();
      return;
    }
    const sh = e.target.closest('[data-shape]');
    if (sh) {
      const key = sh.dataset.key, v = findVar(key);
      send({ type: 'shape', key, shape: sh.dataset.shape, scope: v ? v.scope : undefined, name: v ? v.name : undefined });
      return;
    }
    const tr = e.target.closest('[data-tree1d]');
    if (tr) {
      const key = tr.dataset.tree1d;
      if (treeMode.has(key)) treeMode.delete(key); else treeMode.add(key);
      persistState();
      renderSingleCard(key);
      return;
    }
    const cg = e.target.closest('[data-chargrid]');
    if (cg) {
      const key = cg.dataset.chargrid;
      if (charGrid.has(key)) charGrid.delete(key); else charGrid.add(key);
      persistState();
      renderSingleCard(key);
      return;
    }
    const gt = e.target.closest('[data-gtrans]');
    if (gt) {
      const key = gt.dataset.gtrans;
      if (gridTranspose.has(key)) gridTranspose.delete(key); else gridTranspose.add(key);
      persistState();
      renderSingleCard(key);
      return;
    }
    const gl = e.target.closest('[data-glayout]');
    if (gl) {
      const key = gl.dataset.glayout;
      graphLayout.set(key, gl.dataset.val);
      graphViewBox.delete(key);
      persistState();
      renderSingleCard(key);
      return;
    }
    const gd = e.target.closest('[data-gdir]');
    if (gd) {
      const key = gd.dataset.gdir;
      const cur = graphDirected.get(key) || 'auto';
      const nxt = cur === 'auto' ? 'directed' : (cur === 'directed' ? 'undirected' : 'auto');
      graphDirected.set(key, nxt);
      persistState();
      renderSingleCard(key);
      return;
    }
    const gz = e.target.closest('[data-gzoom]');
    if (gz) {
      const key = gz.dataset.gzoom, dz = Number(gz.dataset.dz);
      if (!dz) graphViewBox.delete(key);
      else {
        const vb = graphViewBox.get(key) || { zoom: 1, tx: 0, ty: 0 };
        graphViewBox.set(key, { ...vb, zoom: Math.max(0.4, Math.min(4, vb.zoom * dz)) });
      }
      renderSingleCard(key);
      return;
    }
    const fold = e.target.closest('[data-card-fold]');
    if (fold) {
      const key = fold.dataset.cardFold;
      if (cardCollapsed.has(key)) cardCollapsed.delete(key); else cardCollapsed.add(key);
      persistState();
      renderSingleCard(key);
      return;
    }
    const pin = e.target.closest('[data-pin]');
    if (pin) {
      const key = pin.dataset.pin;
      if (pinnedCards.has(key)) pinnedCards.delete(key); else pinnedCards.add(key);
      persistState();
      renderLive();
      return;
    }
    const pz = e.target.closest('[data-page-zero]');
    if (pz) { const v = findVar(pz.dataset.pageZero); if (v) requestPage(v, pz.dataset.pageZero, 0); return; }
    const gpz = e.target.closest('[data-gpage-zero]');
    if (gpz) {
      const key = gpz.dataset.gpageZero, v = findVar(key);
      if (v) send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'grid', row: 0, col: 0 });
      return;
    }
    const jto = e.target.closest('[data-jump-to]');
    if (jto) {
      const key = jto.dataset.jumpTo, v = findVar(key), idx = Number(jto.dataset.idx);
      if (v && Number.isFinite(idx)) requestPage(v, key, Math.max(0, idx - Math.floor(S.pageSize / 2)));
      return;
    }
    const pg = e.target.closest('[data-page]');
    if (pg) {
      const key = pg.dataset.page, v = findVar(key); if (!v || !v.view) return;
      const st = Math.max(0, Math.min((v.size || 0) - 1, (v.view.start || 0) + S.pageSize * Number(pg.dataset.dir)));
      requestPage(v, key, st);
      return;
    }
    const gp = e.target.closest('[data-gpage]');
    if (gp) {
      const key = gp.dataset.gpage, v = findVar(key); if (!v || !v.view) return;
      const g = v.view;
      const maxRow = g.rows != null ? Math.max(0, g.rows - 1) : Infinity;
      const maxRowLen = Math.max(0, ...(g.rowLens || (g.cells || []).map(r => r.length)));
      const maxCol = maxRowLen > 0 ? Math.max(0, maxRowLen - 1) : Infinity;
      const row = Math.max(0, Math.min(maxRow, (g.row || 0) + Number(gp.dataset.dr)));
      const col = Math.max(0, Math.min(maxCol, (g.col || 0) + Number(gp.dataset.dc)));
      send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'grid', row, col });
      return;
    }
    const back = e.target.closest('[data-golive]');
    if (back) { cancelPendingSeek(); stopPlay(); send({ type: 'live' }); return; }
    const rp = e.target.closest('[data-replay]');
    if (rp) { stopPlay(); send({ type: 'replay' }); }
  });

  $('#vars').addEventListener('keydown', e => {
    const bt = e.target.closest('[data-bin-toggle]');
    if (bt && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); bt.click(); return; }
    const inp = e.target.closest('input[data-jump]');
    if (inp && e.key === 'Enter') {
      const key = inp.dataset.jump, v = findVar(key); if (!v) return;
      const raw = inp.value.trim();
      let k = parseIntSafe(raw);
      if (k === null) {
        const scal = scalarValues();
        if (scal.has(raw)) k = Math.trunc(scal.get(raw));
      }
      if (k === null) { addLog({ type: 'err', text: `无法解析下标 "${raw}"（请输入非负整数或标量变量名）` }); return; }
      if (k < 0 || (v.size != null && k >= v.size)) { addLog({ type: 'err', text: `下标 ${k} 越界：${v.name} 共 ${v.size} 项（0..${v.size - 1}）` }); return; }
      requestPage(v, key, k);
      return;
    }
    const gj = e.target.closest('input[data-gjump]');
    if (gj && e.key === 'Enter') {
      const key = gj.dataset.gjump, v = findVar(key); if (!v || !v.view) return;
      const parts = gj.value.trim().split(/[\s,]+/).filter(Boolean);
      const scal = scalarValues();
      const resolveNum = s => {
        const n = parseIntSafe(s);
        if (n !== null) return n;
        return scal.has(s) ? Math.trunc(scal.get(s)) : null;
      };
      const row = resolveNum(parts[0]);
      const col = parts.length > 1 ? resolveNum(parts[1]) : (v.view.col || 0);
      if (row === null || col === null || row < 0 || col < 0) {
        addLog({ type: 'err', text: `网格跳转格式："行,列"（如 5,3 或 i,j）` });
        return;
      }
      const maxRow = v.view.rows != null ? Math.max(0, v.view.rows - 1) : row;
      send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'grid', row: Math.min(row, maxRow), col });
    }
  });
  function findVar(key) { return S.live && S.live.vars.find(x => x.scope + ':' + x.name === key); }
  function requestPage(v, key, start) { send({ type: 'page', key, scope: v.scope, name: v.name, mode: 'list', start }); }

  // ---------------------------------------------------------------- 轨迹视图
  function renderTraceState() {
    const st = S.traceState; if (!st) return;
    const el = $('#vars');
    const ctx = captureUIContext(el);
    lazyGroupBuilders.clear();
    const chip = v => `<span class="sc${v.changed ? ' ch' : ''}"><span class="n">${esc(v.name)}</span> = <span class="v">${esc(v.value)}</span></span>`;
    let h = `<div class="banner"><span>轨迹 · <b>第 ${Number(st.step)} 步</b> · <button type="button" class="line-link" data-open-line="${Number(st.line)}" title="在编辑器定位到第 ${Number(st.line)} 行">第 ${Number(st.line)} 行</button> · <span class="mono">${esc(st.fn)}()</span>${st.depth ? `，调用深度 ${Number(st.depth)}` : ''}${st.entry ? '，刚进入函数' : ''}<br>仅含已录制值；重放后可查完整变量。</span><span class="grow"></span>${S.hasSession && S.live && S.live.frame ? '<button type="button" data-golive title="查看调试器当前停下的位置">回到实时</button>' : ''}<button type="button" class="primary" data-replay title="按录制时的输入重新运行到此步，再查询变量或继续单步">重放到此步</button></div>`;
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
      const build = () => {
        let body = groupHTML(scope + ':scalars', '已录制变量', vars.length, () => `<div class="scalars">${vars.map(chip).join('')}</div>`);
        body += groupHTML(scope + ':samples', '数组与容器的已录制下标', arrays.length, () => arrays.map(arrayHTML).join(''));
        return body;
      };
      h += groupHTML('scope:' + scope, scope === 'local' ? `局部变量 · ${st.fn}() 当前栈帧` : '全局变量', vars.length + arrays.length, build, 'scope-group');
    }
    const unknown = st.arrays.filter(a => !a.scope);
    h += groupHTML('scope:unknown', '已录制下标（旧轨迹未记录作用域）', unknown.length, () => unknown.map(arrayHTML).join(''), 'scope-group');
    if (!st.locals.length && !st.globals.length && !st.arrays.length) h += '<div class="empty">这一步没有已录制变量。</div>';
    el.innerHTML = h;
    restoreUIContext(el, ctx);
    renderChips();
  }

  // ---------------------------------------------------------------- 时间线 v2（离屏缓存 + rAF + 缩放 + 播放）
  const PALETTE = ['#2f8f6b', '#3b6ea5', '#a1683a', '#7c5fb8', '#9a4a6b', '#5f8f2f', '#2f7f8f', '#8f7a2f'];
  const ROW_STRIP = 40, ROW_W = 18;
  const cv = $('#tl-canvas');
  let dragging = false, lastSeek = 0, pendingSeek = null;
  let drawRaf = 0, resizeRaf = 0, playTimer = null;
  let lastLabelsSig = '', lastLegendSig = '';

  const tlOffscreen = document.createElement('canvas');
  let tlCacheSig = '';

  function cancelPendingSeek() { clearTimeout(pendingSeek); pendingSeek = null; }
  function stopPlay() {
    if (playTimer) { clearInterval(playTimer); playTimer = null; }
    S.tlPlaying = false;
    const btn = $('#tl-play');
    if (btn) { btn.textContent = '▶'; btn.setAttribute('aria-pressed', 'false'); }
  }
  function togglePlay() {
    if (!S.trace || !S.trace.steps) return;
    if (S.tlPlaying) { stopPlay(); return; }
    if (S.cursor >= S.trace.steps - 1) seek(0);
    S.tlPlaying = true;
    $('#tl-play').textContent = '⏸';
    $('#tl-play').setAttribute('aria-pressed', 'true');
    const stepStride = S.tlSpeed >= 16 ? Math.max(1, Math.floor(S.trace.steps / 400)) : (S.tlSpeed >= 4 ? 2 : 1);
    const interval = S.tlSpeed >= 16 ? 50 : (S.tlSpeed >= 4 ? 90 : 220);
    playTimer = setInterval(() => {
      if (!S.trace || S.cursor >= S.trace.steps - 1) { stopPlay(); return; }
      seek(Math.min(S.trace.steps - 1, S.cursor + stepStride));
    }, interval);
  }

  function ensureTlWindow() {
    const T = S.trace;
    if (!T || !T.steps) { S.tlStart = 0; S.tlEnd = 0; return; }
    if (S.tlEnd <= S.tlStart || S.tlEnd > T.steps) { S.tlStart = 0; S.tlEnd = T.steps; }
  }
  function zoomTimeline(factor, anchorRatio = 0.5) {
    const T = S.trace; if (!T || !T.steps) return;
    ensureTlWindow();
    const span = S.tlEnd - S.tlStart;
    const minSpan = Math.min(T.steps, 20);
    const nextSpan = Math.max(minSpan, Math.min(T.steps, Math.round(span / factor)));
    const anchor = S.tlStart + span * anchorRatio;
    let ns = Math.round(anchor - nextSpan * anchorRatio);
    ns = Math.max(0, Math.min(T.steps - nextSpan, ns));
    S.tlStart = ns;
    S.tlEnd = ns + nextSpan;
    tlCacheSig = '';
    updateZoomControls();
    scheduleDrawCanvas();
  }
  function resetZoom() {
    if (!S.trace) return;
    S.tlStart = 0; S.tlEnd = S.trace.steps;
    tlCacheSig = '';
    updateZoomControls();
    scheduleDrawCanvas();
  }
  function updateZoomControls() {
    const T = S.trace;
    if (!T || !T.steps) return;
    ensureTlWindow();
    const zoomed = S.tlStart > 0 || S.tlEnd < T.steps;
    $('#tl-zrst').hidden = !zoomed;
    const zi = $('#tl-zinfo');
    zi.hidden = !zoomed;
    if (zoomed) zi.textContent = `[${S.tlStart}..${S.tlEnd - 1}]`;
  }

  function updateTimelineHeader() {
    const T = S.trace;
    if (!T || !T.steps) return;
    const st = S.cursor;
    $('#tl-pos').textContent = `第 ${st} / ${T.steps - 1} 步`;
    $('#tl-pos').title = '步骤从 0 开始编号；点击或拖动选步，滚轮缩放';
    const whereEl = $('#tl-where');
    if (st >= 0 && st < T.steps) {
      const line = T.lines[st], fn = T.fns[T.fnIdx[st]] || '';
      whereEl.innerHTML = `<button type="button" class="line-link" data-open-line="${Number(line)}" title="定位到第 ${Number(line)} 行">第 ${Number(line)} 行</button>，${esc(fn)}()${T.meta && T.meta.truncated ? '（未录完）' : ''}`;
    } else {
      whereEl.textContent = '';
    }
    $('#tl-prev').disabled = st <= 0;
    $('#tl-next').disabled = st >= T.steps - 1;
    $('#tl-live').hidden = !(S.hasSession && S.live && S.live.frame && S.viewTrace);
    cv.setAttribute('aria-valuemax', String(Math.max(0, T.steps - 1)));
    cv.setAttribute('aria-valuenow', String(Math.max(0, st)));
    if (st >= 0 && st < T.steps) {
      cv.setAttribute('aria-valuetext', `第 ${st} 步，第 ${T.lines[st]} 行，${T.fns[T.fnIdx[st]] || ''}()`);
    }
    updateZoomControls();
  }

  function renderTimeline(forceCanvas = true) {
    const T = S.trace;
    $('#timeline').hidden = !T || !T.steps;
    if (!T || !T.steps) {
      stopPlay();
      $('#tl-pos').textContent = '';
      $('#tl-where').textContent = '';
      $('#tl-labels').innerHTML = '';
      $('#tl-legend').innerHTML = '';
      lastLabelsSig = '';
      lastLegendSig = '';
      return;
    }
    ensureTlWindow();
    updateTimelineHeader();

    // Update watch labels incrementally
    const wSig = S.watches.map(w => w.expr).join('\0');
    const labEl = $('#tl-labels');
    if (wSig !== lastLabelsSig) {
      lastLabelsSig = wSig;
      let lab = '<div class="tl-row strip-l"><span>执行过程</span></div>';
      S.watches.forEach((w, i) => {
        lab += `<div class="tl-row" title="${esc(w.expr)}"><span class="w-expr">${esc(w.expr)}</span><b class="mono watch-value" data-wval="${i}">${esc(S.watchValues[i] ?? '')}</b><button type="button" data-wprev="${i}" aria-label="跳到 ${esc(w.expr)} 上一次变化" title="上一次变化">◀</button><button type="button" data-wnext="${i}" aria-label="跳到 ${esc(w.expr)} 下一次变化" title="下一次变化">▶</button><button type="button" data-unwatch="${esc(w.expr)}" aria-label="移除监视 ${esc(w.expr)}" title="移除">×</button></div>`;
      });
      labEl.innerHTML = lab;
    } else {
      S.watches.forEach((_, i) => {
        const b = labEl.querySelector(`[data-wval="${i}"]`);
        if (b) b.textContent = S.watchValues[i] ?? '';
      });
    }

    const legSig = T.fns.join('\0') + '|' + S.tlFilterFn;
    if (legSig !== lastLegendSig) {
      lastLegendSig = legSig;
      const shown = T.fns.slice(0, 8);
      const extra = T.fns.length > 8 ? `<span>+${T.fns.length - 8} 个函数</span>` : '';
      $('#tl-legend').innerHTML = shown.map((f, i) =>
        `<button type="button" class="legend-btn${S.tlFilterFn === i ? ' on' : ''}" data-fn-filter="${i}" aria-pressed="${S.tlFilterFn === i}" title="点击高亮/筛选 ${esc(f)}()"><i class="fn-color-${i}"></i>${esc(f)}()</button>`
      ).join('') + extra + `<span title="柱高与源码缩进、调用深度相关">柱高：嵌套 · 菱形：监视变化</span>`;
    }
    if (forceCanvas) drawCanvas();
  }

  function rebuildTlOffscreen(w, h, dpr, style) {
    const T = S.trace;
    const s0 = S.tlStart, s1 = S.tlEnd, span = Math.max(1, s1 - s0);
    tlOffscreen.width = Math.round(w * dpr);
    tlOffscreen.height = Math.round(h * dpr);
    const g = tlOffscreen.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = style.getPropertyValue('--vscode-editor-background').trim() || '#141414';
    g.fillRect(0, 0, w, ROW_STRIP);

    const level = s => (S.indent[T.lines[s] - 1] ?? 1) + Math.min(T.depth[s], 6) * 0.25;
    const bar = (x, bw, lv, fi) => {
      const hh = Math.min(ROW_STRIP - 4, 8 + lv * 7);
      g.globalAlpha = S.tlFilterFn >= 0 && fi !== S.tlFilterFn ? 0.18 : 1;
      g.fillStyle = PALETTE[fi % PALETTE.length];
      g.fillRect(x, ROW_STRIP - hh, bw, hh);
    };
    if (span <= w) {
      const bw = Math.max(1, w / span - (w / span > 3 ? 1 : 0));
      for (let s = s0; s < s1; s++) bar(((s - s0) / span) * w, bw, level(s), T.fnIdx[s]);
    } else {
      const cols = Math.floor(w);
      for (let x = 0; x < cols; x++) {
        const a = s0 + Math.floor(x * span / cols);
        const b = Math.min(s1, Math.max(a + 1, s0 + Math.floor((x + 1) * span / cols)));
        let best = -1, fi = T.fnIdx[a];
        for (let s = a; s < b; s++) {
          const lv = level(s);
          if (S.tlFilterFn >= 0 && T.fnIdx[s] === S.tlFilterFn) { best = Math.max(best, lv); fi = S.tlFilterFn; }
          else if (fi !== S.tlFilterFn && lv > best) { best = lv; fi = T.fnIdx[s]; }
        }
        bar(x, 1, best, fi);
      }
    }
    g.globalAlpha = 1;
    // Bucket watch diamonds per pixel to stay fast & crisp even with 3,000 marks
    const markColor = style.getPropertyValue('--vscode-charts-yellow').trim() || '#e2b85c';
    S.watches.forEach((wt, i) => {
      const y = ROW_STRIP + i * ROW_W;
      g.fillStyle = 'rgba(128,128,128,0.09)';
      g.fillRect(0, y + 1, w, ROW_W - 2);
      g.fillStyle = markColor;
      const drawnPx = new Set();
      for (const [s] of wt.marks) {
        if (s < s0 || s >= s1) continue;
        const x = ((s - s0) + 0.5) / span * w;
        const px = Math.floor(x);
        if (drawnPx.has(px)) continue;
        drawnPx.add(px);
        const cy = y + ROW_W / 2;
        g.beginPath(); g.moveTo(x, cy - 5); g.lineTo(x + 4, cy); g.lineTo(x, cy + 5); g.lineTo(x - 4, cy); g.closePath(); g.fill();
      }
    });
  }

  function scheduleDrawCanvas() {
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => { drawRaf = 0; drawCanvas(); });
  }

  function drawCanvas() {
    const T = S.trace; if (!T || !T.steps) return;
    ensureTlWindow();
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 600;
    const h = ROW_STRIP + S.watches.length * ROW_W + 2;
    const targetW = Math.round(w * dpr), targetH = Math.round(h * dpr);
    if (cv.style.height !== h + 'px') cv.style.height = h + 'px';
    if (cv.width !== targetW || cv.height !== targetH) { cv.width = targetW; cv.height = targetH; }

    const style = getComputedStyle(document.body);
    const bgHex = style.getPropertyValue('--vscode-editor-background').trim() || '#141414';
    const sig = `${T.steps}|${S.tlStart}|${S.tlEnd}|${S.tlFilterFn}|${S.watches.map(x => x.expr + ':' + x.marks.length).join(',')}|${targetW}x${targetH}|${bgHex}`;
    if (sig !== tlCacheSig) {
      rebuildTlOffscreen(w, h, dpr, style);
      tlCacheSig = sig;
    }

    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.drawImage(tlOffscreen, 0, 0, w, h);

    // Future dimming overlay + theme-adaptive playhead cursor
    const span = Math.max(1, S.tlEnd - S.tlStart);
    if (S.cursor >= 0) {
      const cx = ((S.cursor - S.tlStart) + 0.5) / span * w;
      if (cx < w) {
        const startX = Math.max(0, cx);
        g.fillStyle = bgHex;
        g.globalAlpha = 0.52;
        g.fillRect(startX, 0, w - startX, ROW_STRIP);
        g.globalAlpha = 1;
      }
      if (cx >= -2 && cx <= w + 2) {
        const cursorColor = style.getPropertyValue('--vscode-editorCursor-foreground').trim()
          || style.getPropertyValue('--vscode-focusBorder').trim()
          || '#3794ff';
        g.fillStyle = bgHex;
        g.fillRect(Math.round(cx) - 2, 0, 4, h);
        g.fillStyle = cursorColor;
        g.fillRect(Math.round(cx) - 1, 0, 2, h);
      }
    }
  }

  function stepAt(ev) {
    const r = cv.getBoundingClientRect();
    if (!r.width || !S.trace || !S.trace.steps) return Math.max(0, S.cursor);
    ensureTlWindow();
    const frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    const span = Math.max(1, S.tlEnd - S.tlStart);
    return Math.max(S.tlStart, Math.min(S.tlEnd - 1, S.tlStart + Math.floor(frac * span)));
  }

  function markerAt(ev) {
    const r = cv.getBoundingClientRect();
    if (!r.width || !S.trace || !S.trace.steps) return null;
    const y = ev.clientY - r.top;
    if (y < ROW_STRIP) return null;
    const i = Math.floor((y - ROW_STRIP) / ROW_W);
    const wt = S.watches[i]; if (!wt || !wt.marks.length) return null;
    ensureTlWindow();
    const x = ev.clientX - r.left;
    const span = Math.max(1, S.tlEnd - S.tlStart);
    const targetStep = S.tlStart + (x / r.width) * span;
    // Binary search nearest mark
    const marks = wt.marks;
    let lo = 0, hi2 = marks.length - 1;
    while (lo < hi2) {
      const mid = (lo + hi2) >> 1;
      if (marks[mid][0] < targetStep) lo = mid + 1; else hi2 = mid;
    }
    let best = null, bd = 7, nearCount = 0;
    for (let k = Math.max(0, lo - 4); k <= Math.min(marks.length - 1, lo + 4); k++) {
      const [s, v] = marks[k];
      if (s < S.tlStart || s >= S.tlEnd) continue;
      const mx = ((s - S.tlStart) + 0.5) / span * r.width;
      const d = Math.abs(mx - x);
      if (d < 7) nearCount++;
      if (d < bd) { bd = d; best = { s, v, expr: wt.expr, nearCount: 1 }; }
    }
    if (best) best.nearCount = nearCount;
    return best;
  }

  function showTip(ev, text) {
    const tip = $('#tip');
    tip.textContent = text;
    tip.hidden = false;
    const tw = tip.offsetWidth || 160, th = tip.offsetHeight || 24;
    const left = Math.max(4, Math.min(window.innerWidth - tw - 4, ev.clientX + 12));
    const top = Math.max(4, Math.min(window.innerHeight - th - 4, ev.clientY + 14));
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function seek(s) {
    if (!S.trace || !S.trace.steps) return;
    s = Math.max(0, Math.min(S.trace.steps - 1, Math.trunc(s)));
    if (Number.isNaN(s)) return;
    S.cursor = s; S.viewTrace = true;
    // Auto-pan zoomed window if cursor steps outside visible range
    ensureTlWindow();
    if (s < S.tlStart || s >= S.tlEnd) {
      const span = S.tlEnd - S.tlStart;
      S.tlStart = Math.max(0, Math.min(S.trace.steps - span, s - Math.floor(span / 2)));
      S.tlEnd = S.tlStart + span;
      tlCacheSig = '';
    }
    updateTimelineHeader();
    scheduleDrawCanvas();
    const now = Date.now();
    if (now - lastSeek > 40) { lastSeek = now; cancelPendingSeek(); send({ type: 'seek', step: s }); }
    else { cancelPendingSeek(); pendingSeek = setTimeout(() => { pendingSeek = null; lastSeek = Date.now(); send({ type: 'seek', step: S.cursor }); }, 45); }
  }

  cv.addEventListener('pointerdown', ev => {
    if (!S.trace || !S.trace.steps) return;
    stopPlay();
    const mk = markerAt(ev);
    if (mk) { seek(mk.s); $('#tip').hidden = true; return; }
    dragging = true;
    $('#tip').hidden = true;
    try { cv.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    seek(stepAt(ev));
  });
  cv.addEventListener('pointermove', ev => {
    if (!S.trace || !S.trace.steps) return;
    if (dragging) {
      const s = stepAt(ev);
      seek(s);
      showTip(ev, `第 ${s} 步，第 ${S.trace.lines[s]} 行`);
      return;
    }
    const mk = markerAt(ev);
    const s = mk ? mk.s : stepAt(ev);
    const extra = mk && mk.nearCount > 1 ? ` (+${mk.nearCount - 1} 处)` : '';
    showTip(ev, mk ? `第 ${mk.s} 步：${mk.expr} → ${mk.v}${extra}` : `第 ${s} 步，第 ${S.trace.lines[s]} 行`);
  });
  const endDrag = () => { dragging = false; };
  cv.addEventListener('pointerleave', () => { if (!dragging) $('#tip').hidden = true; });
  cv.addEventListener('pointerup', () => { dragging = false; $('#tip').hidden = true; });
  cv.addEventListener('pointercancel', endDrag);
  cv.addEventListener('lostpointercapture', endDrag);

  cv.addEventListener('wheel', ev => {
    if (!S.trace || !S.trace.steps) return;
    ev.preventDefault();
    const r = cv.getBoundingClientRect();
    const ratio = r.width ? Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) : 0.5;
    if (ev.shiftKey) {
      ensureTlWindow();
      const span = S.tlEnd - S.tlStart;
      const shift = Math.round(span * 0.2 * (ev.deltaY > 0 ? 1 : -1));
      S.tlStart = Math.max(0, Math.min(S.trace.steps - span, S.tlStart + shift));
      S.tlEnd = S.tlStart + span;
      tlCacheSig = '';
      updateZoomControls();
      scheduleDrawCanvas();
      return;
    }
    zoomTimeline(ev.deltaY < 0 ? 1.5 : (1 / 1.5), ratio);
  }, { passive: false });

  cv.addEventListener('keydown', ev => {
    if (!S.trace || !S.trace.steps) return;
    const big = Math.max(1, Math.round(S.trace.steps / 20));
    const k = ev.key;
    if (k === 'ArrowRight') seek(S.cursor + (ev.shiftKey ? 10 : 1));
    else if (k === 'ArrowLeft') seek(S.cursor - (ev.shiftKey ? 10 : 1));
    else if (k === 'PageDown') seek(S.cursor + big);
    else if (k === 'PageUp') seek(S.cursor - big);
    else if (k === 'Home') seek(0);
    else if (k === 'End') seek(S.trace.steps - 1);
    else if (k === '+' || k === '=') zoomTimeline(1.6, 0.5);
    else if (k === '-') zoomTimeline(1 / 1.6, 0.5);
    else if (k === '0') resetZoom();
    else if (k === ' ') togglePlay();
    else return;
    ev.preventDefault();
  });

  $('#tl-prev').onclick = () => { stopPlay(); seek(S.cursor - 1); };
  $('#tl-next').onclick = () => { stopPlay(); seek(S.cursor + 1); };
  $('#tl-play').onclick = togglePlay;
  $('#tl-speed').onclick = () => {
    S.tlSpeed = S.tlSpeed === 1 ? 4 : (S.tlSpeed === 4 ? 16 : 1);
    $('#tl-speed').textContent = S.tlSpeed + 'x';
    if (S.tlPlaying) { stopPlay(); togglePlay(); }
  };
  $('#tl-zin').onclick = () => zoomTimeline(2, 0.5);
  $('#tl-zout').onclick = () => zoomTimeline(0.5, 0.5);
  $('#tl-zrst').onclick = resetZoom;
  $('#tl-live').onclick = () => { cancelPendingSeek(); stopPlay(); send({ type: 'live' }); };
  $('#tl-replay').onclick = () => { stopPlay(); send({ type: 'replay' }); };
  $('#tl-where').addEventListener('click', e => {
    const ol = e.target.closest('[data-open-line]');
    if (ol) send({ type: 'openLine', line: Number(ol.dataset.openLine) });
  });
  $('#tl-labels').addEventListener('click', e => {
    const un = e.target.closest('[data-unwatch]');
    if (un) { send({ type: 'removeWatch', expr: un.dataset.unwatch }); return; }
    const wp = e.target.closest('[data-wprev]');
    if (wp) {
      const wt = S.watches[Number(wp.dataset.wprev)];
      if (!wt || !wt.marks.length) return;
      for (let i = wt.marks.length - 1; i >= 0; i--) if (wt.marks[i][0] < S.cursor) { seek(wt.marks[i][0]); return; }
      seek(wt.marks[wt.marks.length - 1][0]);
      return;
    }
    const wn = e.target.closest('[data-wnext]');
    if (wn) {
      const wt = S.watches[Number(wn.dataset.wnext)];
      if (!wt || !wt.marks.length) return;
      for (let i = 0; i < wt.marks.length; i++) if (wt.marks[i][0] > S.cursor) { seek(wt.marks[i][0]); return; }
      seek(wt.marks[0][0]);
    }
  });
  $('#tl-legend').addEventListener('click', e => {
    const fb = e.target.closest('[data-fn-filter]');
    if (!fb) return;
    const idx = Number(fb.dataset.fnFilter);
    S.tlFilterFn = S.tlFilterFn === idx ? -1 : idx;
    tlCacheSig = '';
    renderTimeline(true);
  });
  new ResizeObserver(() => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; drawCanvas(); });
  }).observe(cv);

  // ---------------------------------------------------------------- 输出与查询 v2
  let stdoutBurst = 0, stdoutWindowTs = 0, stdoutRaf = 0;
  function flushStdout() {
    const pre = $('#stdout pre');
    if (S.stdout) {
      pre.className = '';
      pre.textContent = S.stdout.length > STDOUT_DISPLAY ? '…' + S.stdout.slice(-STDOUT_DISPLAY) : S.stdout;
      pre.scrollTop = pre.scrollHeight;
    } else {
      pre.className = 'em';
      pre.textContent = '还没有输出';
    }
    $('#out-len').textContent = S.stdout ? `${S.stdout.length > STDOUT_DISPLAY ? '末 ' : ''}${Math.min(S.stdout.length, STDOUT_DISPLAY).toLocaleString()} 字符` : '';
    $('#out-len').title = S.stdout ? `面板保留最近 ${S.stdout.length.toLocaleString()} 字符；完整输出保存在构建目录的 output.txt。` : '';
  }
  function renderStdout(isAppend = false) {
    if (!isAppend) {
      if (stdoutRaf) { cancelAnimationFrame(stdoutRaf); stdoutRaf = 0; }
      stdoutBurst = 0;
      flushStdout();
      return;
    }
    const now = performance.now();
    if (now - stdoutWindowTs > 20) { stdoutWindowTs = now; stdoutBurst = 1; }
    else stdoutBurst++;
    if (stdoutBurst <= 2) { flushStdout(); return; }
    if (!stdoutRaf) {
      stdoutRaf = requestAnimationFrame(() => { stdoutRaf = 0; flushStdout(); });
    }
  }

  function logHTML(e) {
    const type = LOG_TYPES.has(e.type) ? e.type : 'out';
    let steps = '';
    if (e.steps && e.steps.length) {
      const shown = e.steps.slice(0, 40).map(s => `<button type="button" class="step-link" data-seek="${Number(s)}">#${Number(s)}</button>`).join('');
      const more = e.steps.length > 40 ? `<span class="meta">（共 ${e.steps.length} 步）</span>` : '';
      steps = ' ' + shown + more;
    }
    return `<div class="lg ${type}">${esc(e.text)}${type === 'out' && steps ? '<br>跳到：' + steps : ''}</div>`;
  }
  function addLog(e) {
    S.log.push(e); if (S.log.length > 300) S.log.shift();
    const el = $('#log'); el.insertAdjacentHTML('beforeend', logHTML(e));
    while (el.children.length > 300) el.firstChild.remove();
    el.scrollTop = el.scrollHeight;
  }
  function renderLog() { const el = $('#log'); el.innerHTML = S.log.map(logHTML).join(''); el.scrollTop = el.scrollHeight; }
  $('#log').addEventListener('click', e => { const a = e.target.closest('[data-seek]'); if (a) seek(Number(a.dataset.seek)); });
  $('#b-clear-log').onclick = () => { S.log = []; renderLog(); };

  function updateQueryMode() {
    const el = $('#q-mode');
    if (!el) return;
    if (S.viewTrace) { el.textContent = '轨迹'; el.className = 'q-mode trace'; }
    else { el.textContent = '实时'; el.className = 'q-mode'; }
  }

  function renderChips() {
    let arrName = 'a', nName = 'n', scName = 'ans';
    if (S.live && S.live.vars && S.live.vars.length) {
      const arr = S.live.vars.find(v => v.kind === 'array' || v.kind === 'vector' || v.kind === 'stdarray');
      if (arr) arrName = arr.name;
      const nv = S.live.vars.find(v => v.kind === 'scalar' && /^(n|N|m|len|sz)$/.test(v.name));
      if (nv) nName = nv.name;
      const sv = S.live.vars.find(v => v.kind === 'scalar' && !/^(n|N|i|j)$/.test(v.name));
      if (sv) scName = sv.name;
    } else if (S.traceState) {
      if (S.traceState.arrays && S.traceState.arrays.length) arrName = S.traceState.arrays[0].base;
      const allSc = [...(S.traceState.locals || []), ...(S.traceState.globals || [])];
      if (allSc.length) scName = allSc[0].name;
    }
    const chips = [
      ['help', true, false, '查看查询示例'],
      [`count(${arrName}[1..${nName}] != 0)`, false, false, '统计非零项'],
      [`max(${arrName}[1..${nName}])`, false, false, '查询区间最大值'],
      [`goto ${scName} == `, false, true, '录制后按条件定位'],
      [`changes ${scName}`, false, true, '录制后列出变量变化'],
      [`watch ${scName}`, false, true, '在时间线上标记表达式的变化'],
      ['line ', false, true, '录制后定位到某行'],
    ];
    $('#chips').innerHTML = chips.map(([t, run, needTrace, title]) =>
      `<button type="button" data-chip="${esc(t)}" data-run="${run ? 1 : ''}" ${needTrace && !S.hasTrace ? 'disabled' : ''} title="${esc(needTrace && !S.hasTrace ? '需先录制轨迹' : title)}">${esc(t.trim())}</button>`
    ).join('');
  }
  $('#chips').addEventListener('click', e => {
    const b = e.target.closest('[data-chip]'); if (!b || b.disabled) return;
    if (b.dataset.run) { send({ type: 'query', text: b.dataset.chip }); return; }
    const q = $('#q'); q.value = b.dataset.chip; q.focus(); q.setSelectionRange(q.value.length, q.value.length);
  });

  // Tab 自动补全
  const BASE_CMDS = ['help', 'record', 'replay', 'goto ', 'changes ', 'watch ', 'unwatch ', 'line ', 'step ', 'count(', 'max(', 'min(', 'sum(', 'find('];
  let acMatches = [], acIdx = -1, acPrefixStart = 0;
  function completionPool() {
    const set = new Set(BASE_CMDS);
    if (S.live && S.live.vars) for (const v of S.live.vars) set.add(v.name);
    if (S.traceState) {
      for (const v of [...(S.traceState.locals || []), ...(S.traceState.globals || [])]) set.add(v.name);
      for (const a of (S.traceState.arrays || [])) set.add(a.base);
    }
    return [...set];
  }
  function clearAcHint() { acMatches = []; acIdx = -1; $('#q-hint').hidden = true; }
  function submitQuery() {
    const q = $('#q'), text = q.value.trim();
    if (!text) return;
    clearAcHint();
    if (hist[hist.length - 1] !== text) hist.push(text);
    if (hist.length > 100) hist.shift();
    hi = hist.length; draftQuery = '';
    persistState();
    send({ type: 'query', text });
    q.value = '';
  }
  $('#q-send').onclick = submitQuery;
  $('#q').addEventListener('input', clearAcHint);
  $('#q').addEventListener('keydown', e => {
    const q = e.target;
    if (e.key === 'Enter') { submitQuery(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      const pos = q.selectionStart ?? q.value.length;
      if (acMatches.length && acIdx >= 0) {
        acIdx = (acIdx + 1) % acMatches.length;
        const pick = acMatches[acIdx];
        q.value = q.value.slice(0, acPrefixStart) + pick + q.value.slice(pos);
        const np = acPrefixStart + pick.length;
        q.setSelectionRange(np, np);
        $('#q-hint').textContent = `补全 (${acIdx + 1}/${acMatches.length}): ${acMatches.slice(0, 6).join('  ')}`;
        $('#q-hint').hidden = false;
        return;
      }
      const before = q.value.slice(0, pos);
      const m = /([A-Za-z_]\w*)$/.exec(before);
      if (!m) return;
      const tok = m[1].toLowerCase();
      acPrefixStart = pos - m[1].length;
      acMatches = completionPool().filter(c => c.toLowerCase().startsWith(tok) && c !== m[1]);
      if (!acMatches.length) { clearAcHint(); return; }
      acIdx = 0;
      const pick = acMatches[0];
      q.value = q.value.slice(0, acPrefixStart) + pick + q.value.slice(pos);
      const np = acPrefixStart + pick.length;
      q.setSelectionRange(np, np);
      if (acMatches.length > 1) {
        $('#q-hint').textContent = `补全 (1/${acMatches.length}): ${acMatches.slice(0, 6).join('  ')} (再按 Tab 切换)`;
        $('#q-hint').hidden = false;
      }
      return;
    }
    if (e.key === 'ArrowUp' && hist.length) {
      if (hi === hist.length) draftQuery = q.value;
      hi = Math.max(0, hi - 1);
      q.value = hist[hi];
      clearAcHint();
      e.preventDefault();
    } else if (e.key === 'ArrowDown' && hist.length) {
      hi = Math.min(hist.length, hi + 1);
      q.value = hi === hist.length ? draftQuery : hist[hi];
      clearAcHint();
      e.preventDefault();
    } else if (e.key === 'Escape') {
      clearAcHint();
    }
  });

  // ---------------------------------------------------------------- 消息分发
  window.addEventListener('message', ev => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'reset':
        cancelPendingSeek(); stopPlay(); dragging = false;
        Object.assign(S, {
          live: null, lastStopSeq: null, lastFrameKey: null,
          prevLive: new Map(), prevSizes: new Map(), prevKeys: new Map(),
          trace: null, indent: [], cursor: -1, traceState: null, viewTrace: false, tracePointers: {},
          watches: [], watchValues: [], stdout: '', hasTrace: false,
          tlStart: 0, tlEnd: 0, tlFilterFn: -1,
        });
        overlayCache.clear(); overlayRequested.clear(); graphCoords.clear();
        tlCacheSig = ''; lastLabelsSig = ''; lastLegendSig = '';
        $('#tip').hidden = true;
        renderLive(); renderTimeline(false); renderStdout(false); updateQueryMode();
        break;
      case 'status':
        Object.assign(S, { status: m.text, phase: m.phase, hasSession: !!m.hasSession, hasTrace: !!m.hasTrace });
        if (m.input !== undefined) S.input = m.input;
        if (m.source !== undefined) S.source = m.source;
        if (m.sourceFile !== undefined) S.sourceFile = m.sourceFile;
        if (m.isTab !== undefined) S.isTab = !!m.isTab;
        renderBar();
        if (S.trace) updateTimelineHeader();
        renderChips();
        break;
      case 'input': S.input = m.input; renderBar(); break;
      case 'live': {
        cancelPendingSeek();
        if (Number.isInteger(m.pageSize) && m.pageSize > 0) S.pageSize = m.pageSize;
        const hasStopSeq = m.stopSeq !== undefined && m.stopSeq !== null;
        const isNewStop = hasStopSeq ? (m.stopSeq !== S.lastStopSeq) : true;
        if (hasStopSeq) S.lastStopSeq = m.stopSeq;
        if (isNewStop) {
          const prevSrc = S.live && S.live.frame ? S.live : null;
          const sameFrame = !m.frameKey || !S.lastFrameKey || m.frameKey === S.lastFrameKey;
          S.prevLive = snapshotMap(prevSrc, sameFrame);
          S.prevSizes = snapshotSizes(prevSrc, sameFrame);
          S.prevKeys = snapshotKeys(prevSrc, sameFrame);
          overlayRequested.clear();
        }
        if (m.frameKey !== undefined) S.lastFrameKey = m.frameKey;
        S.live = m.frame ? { frame: m.frame, vars: m.vars, pointers: m.pointers || {} } : null;
        if (m.pointers && Object.keys(m.pointers).length) S.tracePointers = m.pointers;
        S.viewTrace = false;
        renderLive();
        if (S.trace) updateTimelineHeader();
        updateQueryMode();
        break;
      }
      case 'window': {
        if (Number.isInteger(m.pageSize) && m.pageSize > 0) S.pageSize = m.pageSize;
        const v = findVar(m.key);
        if (v) {
          // NEVER overwrite S.prevLive on page/shape refresh!
          v.view = m.view;
          if (m.viewShape) v.viewShape = m.viewShape;
          else if (m.view && (m.view.kind === 'grid' || m.view.kind === 'adj')) v.viewShape = m.view.kind;
          else if (m.view && (m.view.items || m.view.entries)) v.viewShape = 'list';
          renderSingleCard(m.key);
        }
        break;
      }
      case 'overlayData': {
        overlayCache.set(m.key, { stopSeq: m.stopSeq ?? S.lastStopSeq, start: m.start || 0, items: m.items || [] });
        for (const [gKey, ovKey] of graphOverlay) {
          if (ovKey === m.key) renderSingleCard(gKey);
        }
        break;
      }
      case 'trace':
        S.trace = m.summary;
        S.indent = m.indent || [];
        S.cursor = 0;
        S.hasTrace = !!(m.summary && m.summary.steps);
        S.tlStart = 0;
        S.tlEnd = S.trace ? S.trace.steps : 0;
        S.tlFilterFn = -1;
        if (m.pointers && Object.keys(m.pointers).length) S.tracePointers = m.pointers;
        tlCacheSig = '';
        renderTimeline(true);
        renderChips();
        break;
      case 'traceState':
        S.traceState = m.state; S.cursor = m.state.step; S.viewTrace = !!m.view;
        if (m.watchValues) S.watchValues = m.watchValues;
        if (S.viewTrace || !S.live) renderTraceState();
        renderTimeline(true);
        updateQueryMode();
        break;
      case 'cursor': S.cursor = m.step; updateTimelineHeader(); scheduleDrawCanvas(); break;
      case 'watches': S.watches = m.items || []; tlCacheSig = ''; renderTimeline(true); break;
      case 'runAllResult':
        S.runAll = m;
        if (m.running) S.runAllSelected = null;
        else if (Array.isArray(m.cases)) {
          if (!m.cases.some(c => c.id === S.runAllSelected)) S.runAllSelected = null;
          const bad = m.cases.find(c => c.verdict === 'WA' || c.verdict === 'RE' || c.verdict === 'TLE');
          if (bad && S.runAllSelected == null) S.runAllSelected = bad.id;
        }
        renderRunAll();
        renderBar();
        break;
      case 'log': addLog(m.entry); break;
      case 'logAll': S.log = (m.entries || []).slice(); renderLog(); break;
      case 'stdout':
        S.stdout = ((m.append ? S.stdout : '') + m.text).slice(-STDOUT_KEEP);
        renderStdout(!!m.append);
        break;
    }
  });

  renderBar(); renderLive(); renderStdout(false); renderChips();
  send({ type: 'ready' });
})();

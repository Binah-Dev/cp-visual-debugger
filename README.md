# CP Visual Debugger (CP-VIZ)

[English](README.md) | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/Binah-Dev/cp-visual-debugger)](https://github.com/Binah-Dev/cp-visual-debugger/releases)
[![CI](https://github.com/Binah-Dev/cp-visual-debugger/actions/workflows/ci.yml/badge.svg)](https://github.com/Binah-Dev/cp-visual-debugger/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE.txt)
[![VS Code](https://img.shields.io/badge/VS%20Code-%3E%3D1.85.0-007ACC.svg)](https://code.visualstudio.com/)

> **One-keystroke competitive programming debugger, algorithm visualizer, execution timeline, and CPH batch judge for C/C++ in VS Code.**
> Built directly on GCC / MinGW-w64 + GDB (Python) — zero dependency on Microsoft's C/C++ extension.

![CP Visual Debugger — Dijkstra Shortest Path Showcase](docs/images/demo-graph-dijkstra.png)

## Why CP-VIZ?

- **Instant F5 Debugging with Fast Incremental Builds**: Press <kbd>F5</kbd> in any `.cpp`/`.c` file to save, compile, pipe sample input, and stop at breakpoints (or `main`). Powered by `-MMD` SHA-1 header dependency caching (`0ms` on unchanged rebuilds) and automatic `<bits/stdc++.h>` precompiled headers (`.gch`, 2–3× faster cold builds).
- **Zero-Lag Huge Arrays**: Inspecting `int a[200000]` never freezes GDB — CP-VIZ reads contiguous memory in chunks (default 10 items per page) and slices `[10..199999]` on demand. Infinity sentinels (`0x3f3f3f3f`, `INT_MAX`, `LLONG_MAX`, `1e18`, etc.) display cleanly as `∞` / `-∞`.
- **Visualizations Built for Algorithms**: Arrays with live index pointer badges (`i`, `u`, `v`), 2D DP heatmaps with `(i, j)` crosshairs, weighted graphs with node-overlay arrays (`dist`, `vis`), min/max heap trees, 1-indexed segment/binary trees, KMP character grids, and compact bitsets.
- **Native CPH Integration & Batch Judge**: Automatically reads Competitive Programming Helper (`.cph/*.prob`) test cases. Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> to compile once with `-O2`, run all cases concurrently, see `AC` / `WA` / `TLE` / `RE` verdicts with first-line diffs, and click **Debug** on any failing case to jump straight into GDB with that exact input.
- **Time-Travel Execution Timeline & Deterministic Replay**: Record line-by-line execution, scrub through loop iterations with inline variable values and hit counts, search with `goto` / `changes` / `watch`, and fast-forward replay deterministically to any historical step for a full live debug session.

---

## Visual Feature Gallery

### 1. Weighted Graphs, Node Overlays & Min-Heap (`priority_queue`)

Visualize adjacency lists (`vector<pair<int,int>> g[N]`, `vector<array<int,2>> g[N]`, `vector<tuple<...>>`, struct edges) as interactive graphs with circular or BFS-tree layout, curved bidirectional/self-loop edges, active `u → v` edge highlighting, live **Node Overlay** binding (`dist[]`, `vis[]`), and `priority_queue` rendered as a true binary heap tree with `大根堆` / `小根堆` indicators.

![Dijkstra Graph, Node Overlay, Min-Heap and Distance Array](docs/images/demo-graph-dijkstra.png)

### 2. 2D DP Heatmaps, `(i, j)` Crosshairs & Binary Bitmasks

Inspect 2D C arrays, `vector<vector<T>>`, and 2D `std::array` as scrollable, sticky-header heatmaps with percentile-clamped color scales, `∞` sentinels, `(i, j)` crosshair highlights, one-click **Transpose (`T`)**, `old → new` change diffs, and scalar `0b` binary + popcount toggle for bitmask DP states.

![2D DP Heatmap with Crosshair and Bitmask Toggle](docs/images/demo-dp-grid.png)

### 3. 1-Indexed Segment Trees, KMP String Grids & Compact `bitset`

Switch any 1D array into a **1-indexed binary/segment tree (`树(1-idx)`)** SVG view, inspect `std::string` as an indexed **character grid (`字符格`)** with pointer badges (`i`, `j`), and view `std::bitset<N>` with `popcount`, active `{setBits}`, and a compact bit-strip.

![Segment Tree, KMP Character Grid, and Compact Bitset](docs/images/demo-segtree-kmp.png)

### 4. Execution Trace Timeline v2 & CPH Batch Judge Strip

Record execution traces (`● 录制轨迹`) to visualize nested call/loop depth bars, zoom & pan the timeline, step or auto-play (`1x / 4x / 16x`), track watched expressions with `◀ / ▶` change jumps, and view `Ctrl+Shift+F5` batch judge verdicts (`AC`, `WA` diff preview, `TLE`, Windows NTSTATUS `RE` decoding) with 1-click case debugging. Need a wide canvas? Click **`⤢`** (or run `CP: 在编辑器标签页打开可视化面板`) to pop out a synced editor tab.

![Execution Trace Timeline v2 and CPH Batch Results Strip](docs/images/demo-timeline-cph.png)

### 5. Narrow Sidebar Ergonomics

Designed to stay crisp and responsive even inside a narrow 420 px VS Code sidebar: locked full-viewport scrolling, independent variable area, clickable off-page pointer jump badges (`u=15 ▶`), compact stdout preview, and always-accessible query bar with dynamic variable-aware quick chips.

![Narrow VS Code Sidebar Ergonomics](docs/images/demo-sidebar-compact.png)

---

## Installation & Quick Start

### 1. Install the Extension

Download the latest `cp-visual-debugger-0.2.0.vsix` from [GitHub Releases](https://github.com/Binah-Dev/cp-visual-debugger/releases), then install via either method:

- **VS Code UI**: Open Extensions (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → click `···` (top right) → **Install from VSIX…** → select `cp-visual-debugger-0.2.0.vsix`.
- **CLI**:

```bash
code --install-extension cp-visual-debugger-0.2.0.vsix
```

### 2. Toolchain Requirements

CP-VIZ requires **`g++`** and a **Python-enabled `gdb`**:

- **Windows**: MSYS2 UCRT64 or WinLibs MinGW-w64 (both bundle GCC + Python-enabled GDB). See the step-by-step **[Toolchain Setup Guide (English)](docs/setup.en.md)** / **[工具链安装指南（中文）](docs/setup.md)**.
- **Linux**: `sudo apt install g++ gdb` (or your distro equivalent).
- **macOS**: Homebrew `gcc` + codesigned `gdb` (see `docs/setup.en.md`).

Verify your setup anytime from the VS Code Command Palette (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>) via **`CP: 检查 g++ / GDB 工具链`**.

### 3. Quick Start

1. Open any `.cpp` file (try one from [`examples/`](examples/README.md)!). Prepare sample cases in **CPH**, or place a matching `.in` file next to the source.
2. Click the left gutter to set a breakpoint and press <kbd>F5</kbd>.
3. Click the **CP-VIZ** icon in the Activity Bar (or click **`⤢`** to pop out into a wide editor tab).
4. Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> to batch-judge all CPH cases with `-O2`, or click **录制轨迹** to record and scrub the execution timeline.

---

## Interactive Runnable Examples

Try CP-VIZ v0.2.0 immediately with the 4 ready-to-run C++17 example problems in [`examples/`](examples/README.md) (each paired with `.in` and `.out` files):

| Example | Breakpoint | What to Try in CP-VIZ |
| --- | --- | --- |
| [`examples/dijkstra_graph.cpp`](examples/dijkstra_graph.cpp) | **L46** | Weighted graph view, **Node Overlay (`dist` / `vis`)**, **Min-Heap (`小根堆`)**, `u → v` edge highlight, `∞` sentinels |
| [`examples/knapsack_dp.cpp`](examples/knapsack_dp.cpp) | **L31 / L47** | **2D DP Heatmap**, **`(i, j)` crosshair**, **Transpose (`T`)**, scalar **`0b` bitmask** toggle |
| [`examples/segtree_kmp.cpp`](examples/segtree_kmp.cpp) | **L35 / L70** | 1D **`树(1-idx)`** segment tree SVG, string **`字符格`** KMP view with `i`/`j` pointers, compact **`bitset`** strip |
| [`examples/trace_bug_hunt.cpp`](examples/trace_bug_hunt.cpp) | **`● 录制轨迹` / L46** | **Trace Timeline v2**, single-line recursion/loop tracking, `goto comp == 2` / `changes fa[4]` / `watch comp`, fast **Replay** |

See [`examples/README.md`](examples/README.md) for exact breakpoint lines and walkthrough steps.

---

## Shortcuts & CPH Batch Judge

| Shortcut | Command | Action |
| --- | --- | --- |
| <kbd>F5</kbd> | `cpviz.debug` | Save, compile (`-g -O0`), attach CPH / `.in` input, and start debugging |
| <kbd>Ctrl</kbd>+<kbd>F5</kbd> | `cpviz.run` | Compile (`-O2`), run current sample (supports `freopen`), and compare output (`token` / `exact` / `float`) |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> | `cpviz.runAll` | Compile once (`-O2`), run all CPH / `.in` cases concurrently, show `AC/WA/TLE/RE` strip + 1-click debug |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>→</kbd> / <kbd>←</kbd> | `cpviz.traceForward` / `traceBack` | Step forward / backward on the execution trace timeline |
| Command Palette / **`⤢`** | `cpviz.openPanelTab` | Open a synced wide-screen CP-VIZ panel in an editor tab |

- **Zero-sleep CPH reads**: Automatically discovers CPH `.prob` files (including custom `cph.general.saveLocation` and Windows drive-letter casing), remembers the chosen case by stable test ID, and re-reads the latest saved input on every launch.
- **OJ-accurate diff & crash decoding**: Supports `token` (whitespace-normalized), `exact`, and `float` (relative/absolute tolerance `cpviz.run.floatEps`) modes, plus Windows NTSTATUS decoding (`SIGSEGV`, `Stack Overflow`, `Div/0`, `Abort`).

---

## Query Language & Trace Commands

Available in the panel's bottom query bar (with Tab-autocomplete & `↑`/`↓` history), Debug Console, and Watch panel:

| Expression / Command | Description |
| --- | --- |
| `dist[u]`, `a[i][j].first`, `g[2]`, `::a[0]`, `mp[k]` | Side-effect-free indexing (never mutates `std::map` / `unordered_map`, supports variables & global `::` disambiguation) |
| `dist[1..n]`, `ptr[0..15]` | Slice up to 50 elements from arrays, vectors, or raw pointers |
| `pq.top()`, `st.size()`, `q.front()`, `v.back()`, `a.size() + b.size()` | Simulated container member access without inferior function calls |
| `count(dist[1..n] != INF)`, `max(a)`, `min(a[l..r])`, `sum(a[0..9])`, `find(a, 7)` | Fast bulk streaming aggregations over large arrays/containers |
| `goto u == 4`, `goto dist[5] != INF` | Jump to the next timeline step where the condition becomes true |
| `changes dist[4]` | List every timeline step where `dist[4]` changed (clickable links) |
| `watch ans` / `unwatch ans` | Pin a diamond change-marker track on the timeline |
| `line 25` / `step 120` | Jump to the next hit of line 25 or directly to step 120 |
| `record` / `replay` | Start recording a trace / deterministically replay to the current timeline step |

---

## Supported Data Structures

- **STL Containers**: `vector`, `vector<bool>`, `array`, `deque`, `list`, `forward_list`, `set`, `multiset`, `map`, `multimap`, `unordered_set`, `unordered_map`, `priority_queue`, `stack`, `queue`, `pair`, `tuple`, `bitset`, `string`, `wstring`, `string_view`, `span`, `optional`, `variant`, `valarray`, `std::pmr::*`.
- **Competitive Programming Extensions**: `__gnu_pbds::tree` (ordered set/map), `__gnu_pbds::gp_hash_table`, `__gnu_pbds::cc_hash_table`, `__int128` / `unsigned __int128`, raw C arrays & pointers (expandable struct pointers `Node*` and `char*` C-string previews), user `namespace` globals.
- **Printer-less Resilience**: Direct memory/node decoders for libstdc++ RB-trees, hashtables, lists, and PBDS containers even if system GDB pretty-printers are missing.

---

## Settings Reference

| Setting | Default | Description |
| --- | --- | --- |
| `cpviz.compiler.path` | `g++` | Compiler path (auto-searches `PATH` and common MinGW/MSYS2 locations) |
| `cpviz.compiler.flags` | `-std=c++17 -g -O0 -Wall -Wextra` | Compilation flags for debugging (`-g` is always enforced) |
| `cpviz.run.flags` | `-std=c++17 -O2 -Wall -Wextra` | Compilation flags for `Ctrl+F5` run and `Ctrl+Shift+F5` batch judge |
| `cpviz.run.diffMode` | `token` | Answer comparison mode: `token`, `exact`, or `float` |
| `cpviz.run.floatEps` | `1e-6` | Max absolute/relative error for `float` diff mode |
| `cpviz.run.timeoutSeconds` | `5` | Per-case timeout (seconds) for run / batch judge |
| `cpviz.build.usePch` | `true` | Auto-build and reuse `<bits/stdc++.h>.gch` precompiled header |
| `cpviz.build.dir` | `""` | Custom ASCII build cache directory (Windows defaults to ASCII path if temp dir contains non-ASCII) |
| `cpviz.compiler.stackSizeMB` | `256` | Windows stack size in MB (`-Wl,--stack=...`); `0` disables |
| `cpviz.compiler.boundsCheck` | `false` | Append `-D_GLIBCXX_ASSERTIONS` to trap out-of-bounds `vector` accesses |
| `cpviz.gdb.path` | `""` | GDB path (auto-detects alongside `g++` first, then `PATH`) |
| `cpviz.view.defaultCount` | `10` | Default items per page for arrays and containers (`1..200`) |
| `cpviz.view.sentinels` | `LLONG_MAX`, `INT_MAX`, `0x3f3f3f3f`, … | Values rendered as `∞` / `-∞` |
| `cpviz.trace.maxSteps` / `maxSeconds` | `50000` / `10` | Step and wall-clock limits for trace recording |
| `cpviz.trace.showHitCounts` | `true` | Show inline line hit counts (`×N`) while inspecting a trace |
| `cpviz.io.unbufferedStdout` | `true` | Disable stdout buffering in debug mode (works even after `sync_with_stdio(false)`) |
| `cpviz.f5Override` | `true` | Bind `F5` / `Ctrl+F5` / `Ctrl+Shift+F5` in C/C++ editors to CP-VIZ |

Custom `launch.json` configurations with `"type": "cpviz"` are also supported (built-in snippets available).

---

## Build from Source & Contributing

Requires **Node.js 20+**, **`g++`**, and **Python-enabled `gdb`**:

```bash
git clone https://github.com/Binah-Dev/cp-visual-debugger.git
cd cp-visual-debugger
npm install
npm run typecheck
npm run vscode:prepublish
npm run package        # builds cp-visual-debugger-*.vsix
```

Run the automated test suites:

```bash
npm test               # 8 suites: DAP, GDB, Trace, Controller, Run, CPH, v0.2.0 Host
npm run test:panel     # 62 headless Edge/Chrome Webview rendering & CSP checks
```

Issues and pull requests are welcome at [GitHub Issues](https://github.com/Binah-Dev/cp-visual-debugger/issues).

---

## Known Limitations

- Targets single-threaded C/C++ programs (standard for competitive programming).
- Live debugging requires `-O0` so local variables are not optimized away (`Ctrl+F5` / `Ctrl+Shift+F5` run separately with `-O2`).
- Execution trace recording steps through GDB in Python (a few thousand steps per second) — ideal for sample-sized inputs; shrink inputs or adjust `cpviz.trace.*` for larger runs.
- On Windows, binaries and temp files are placed in an ASCII build directory so GDB works cleanly even when your source files live in Unicode/Chinese paths.

## License

[MIT](LICENSE.txt)

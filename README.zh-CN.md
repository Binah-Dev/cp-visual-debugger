# CP Visual Debugger：算法题一键调试与可视化

[English](README.md) | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/Binah-Dev/cp-visual-debugger)](https://github.com/Binah-Dev/cp-visual-debugger/releases)
[![CI](https://github.com/Binah-Dev/cp-visual-debugger/actions/workflows/ci.yml/badge.svg)](https://github.com/Binah-Dev/cp-visual-debugger/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE.txt)
[![VS Code](https://img.shields.io/badge/VS%20Code-%3E%3D1.85.0-007ACC.svg)](https://code.visualstudio.com/)

> **专为 C/C++ 算法竞赛（ACM / OI / Codeforces / AtCoder）打造的 VS Code 一键调试、数据结构可视化、执行轨迹时间线与 CPH 批量评测扩展。**
> 底层基于 MinGW-w64 / GCC + GDB（Python 扩展），自带调试适配器，不依赖微软 C/C++ 扩展。

![CP Visual Debugger — Dijkstra 最短路可视化演示](docs/images/demo-graph-dijkstra.png)

## 为什么选择 CP-VIZ？

- **一键 F5 调试 + 极速增量编译**：打开任意 `.cpp`/`.c` 文件按 <kbd>F5</kbd> 即可保存、编译、接入样例输入并停在断点（无断点时停在 `main`）。内置基于 `-MMD` 与内容 SHA-1 的安全头文件依赖缓存（未改代码 `0ms` 跳过重编）与 `<bits/stdc++.h>` 自动预编译头（`.gch`，冷编译提速 2–3 倍）。
- **20 万大数组不卡死**：停下时只取变量元数据，数组和容器默认只展开前 10 项（可配置），连续内存整块分页读取，翻到 `[199990..199999]` 与第 0 项一样快。`0x3f3f3f3f`、`INT_MAX`、`LLONG_MAX`、`1e18` 等无穷大哨兵自动显示为 `∞` / `-∞`。
- **把数据结构画成你脑子里的样子**：带下标指针（`i`、`u`、`v`）的数组格、带 `(i, j)` 十字准星与热力图的二维 DP 表、带 `dist`/`vis` 节点叠加层的加权图、大小根堆树、1-indexed 线段树/二叉树、KMP 字符格、紧凑 `bitset` 条与 `0b` 二进制状压视图。
- **原生 CPH 联动 + 一键批量全测**：自动识别 CPH（`.cph/*.prob`）样例，无需另建 `.in`。按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> 一次 `-O2` 编译并发评测全部样例，面板展示每组 `AC` / `WA` / `TLE` / `RE` 判定、耗时与首处差异，点任意失败样例的 **调试** 按钮即可切到该组样例直接 F5 调试。
- **执行轨迹时间线 + 确定性快速重放**：逐行录制运行轨迹，拖动时间线回看任意一步的变量变化、行执行次数与递归深度；支持 `goto` / `changes` / `watch` 定位逻辑走偏的精确步骤，并一键确定性重放到该步进入真实调试现场。

---

## 核心可视化演示

### 1. 加权图、节点数据叠加与最小堆（`priority_queue`）

支持将邻接表（`vector<pair<int,int>> g[N]`、`vector<array<int,2>> g[N]`、`vector<tuple<...>>` 及自定义边结构体）渲染为交互式图画布：支持环形 / BFS 分层树布局、双向弯边与自环、当前 `u → v` 边高亮、实时 **节点叠加层**（将 `dist[]` / `vis[]` 等数组值直接叠印到对应节点上），并将 `priority_queue` 渲染为带 `大根堆` / `小根堆` 标识的真实堆树。

![Dijkstra 加权图、节点叠加层、小根堆与距离数组](docs/images/demo-graph-dijkstra.png)

### 2. 二维 DP 热力图、`(i, j)` 十字准星与二进制状压

二维原生数组、`vector<vector<T>>` 与二维 `std::array` 自动以冻结表头热力图展示：支持分位数截断正负双色阶、`∞` 哨兵标记、`(i, j)` 十字准星高亮、一键 **转置（`T`）**、本步变更高亮与 `旧值 → 新值` 悬浮提示；标量支持一键切换 **`0b` 二进制 + popcount**，状压 DP 一目了然。

![二维 DP 热力图、十字准星与二进制状压切换](docs/images/demo-dp-grid.png)

### 3. 线段树（`树(1-idx)`）、KMP 字符格与紧凑 `bitset`

任意一维数组可一键切换为 **1-indexed 二叉树 / 线段树（`树(1-idx)`）** SVG 视图；`std::string` 可切换为带 `i`/`j` 下标指针的 **字符格（`字符格`）** 视图；`std::bitset<N>` 紧凑显示置位个数 `popcount`、置位下标集合 `{setBits}` 与位条带。

![线段树、KMP 字符格与紧凑 bitset 视图](docs/images/demo-segtree-kmp.png)

### 4. 执行轨迹时间线 v2 与 CPH 批量评测结果条

点击「录制轨迹」即可生成带代码嵌套深度柱状图的时间线 v2：支持滚轮缩放平移、自动播放（`1x / 4x / 16x`）、多条 `watch` 监视轨道与 `◀ / ▶` 变化跳转按钮，以及查询栏的 `changes` / `goto` 可点击步数链接。顶部同时集成 CPH 批量全测结果条，支持 `AC / WA / TLE / RE` 判定、差异预览与一键调试失败样例。需要宽屏看大图或大 DP 表？点击顶部 **`⤢`**（或运行 `CP: 在编辑器标签页打开可视化面板`）即可在编辑器区弹出同步标签页。

![执行轨迹时间线 v2 与 CPH 批量评测结果条](docs/images/demo-timeline-cph.png)

### 5. 窄侧边栏人体工学适配

即便在 420 px 宽的 VS Code 窄侧边栏中也能保持清晰紧凑：全视口锁定滚动、变量区独立滚动、超出当前分页的下标指针显示可点击跳转徽章（`u=15 ▶`）、简洁的输出预览与始终可见的智能动态查询快捷芯片。

![VS Code 窄侧边栏布局演示](docs/images/demo-sidebar-compact.png)

---

## 安装方法

### 1. 安装插件

前往 [GitHub Releases](https://github.com/Binah-Dev/cp-visual-debugger/releases) 下载最新版本的 `cp-visual-debugger-0.2.0.vsix`，使用以下任一方式安装：

- **VS Code 界面安装**：打开扩展侧栏（<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>）→ 右上角 `···` → **从 VSIX 安装…** → 选择下载的 `cp-visual-debugger-0.2.0.vsix`。
- **命令行安装**：

```bash
code --install-extension cp-visual-debugger-0.2.0.vsix
```

### 2. 工具链环境要求

需要 **`g++`** 和 **带 Python 支持的 `gdb`**：

- **Windows**：推荐 MSYS2 UCRT64 或 WinLibs MinGW-w64（均自带 Python 支持的 GDB）。详细安装与排查步骤请查看 **[工具链安装指南（中文）](docs/setup.md)** / **[Toolchain Setup Guide (English)](docs/setup.en.md)**。
- **Linux**：`sudo apt install g++ gdb`（或对应发行版包管理器）。
- **macOS**：Homebrew 安装 `gcc` 与 `gdb` 并完成签名（见 `docs/setup.md`）。

安装后可在命令面板（<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>）运行 **`CP: 检查 g++ / GDB 工具链`** 一键校验。

### 3. 快速开始

1. 打开任意 `.cpp` 文件（推荐先打开 [`examples/`](examples/README.md) 里的示例题体验），在 CPH 载入样例或在同目录放同名 `.in`。
2. 在行号左侧点一下设断点，按 <kbd>F5</kbd>。
3. 点击左侧活动栏的 **CP-VIZ** 图标查看可视化，或点击面板右上角 **`⤢`** 在编辑器标签页宽屏打开。
4. 按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> 用 `-O2` 并发评测全部 CPH 样例，或点「录制轨迹」拖动时间线回溯执行过程。

---

## 可运行示例体验

仓库内置 4 道可直接编译运行的 C++17 经典算法示例题（附带配套 `.in` / `.out` 样例），详见 [`examples/README.md`](examples/README.md)：

| 示例文件 | 推荐断点 | 推荐体验的 CP-VIZ v0.2.0 功能 |
| --- | --- | --- |
| [`examples/dijkstra_graph.cpp`](examples/dijkstra_graph.cpp) | **L46** | 加权图视图、**节点叠加层（`dist` / `vis`）**、**小根堆树**、`u → v` 边高亮、`∞` 哨兵 |
| [`examples/knapsack_dp.cpp`](examples/knapsack_dp.cpp) | **L31 / L47** | **二维 DP 热力图**、**`(i, j)` 十字准星**、**转置（`T`）**、标量 **`0b` 二进制状压** |
| [`examples/segtree_kmp.cpp`](examples/segtree_kmp.cpp) | **L35 / L70** | 一维 **`树(1-idx)`** 线段树视图、字符串 **`字符格`** KMP 视图（含 `i`/`j` 指针）、紧凑 **`bitset`** 条带 |
| [`examples/trace_bug_hunt.cpp`](examples/trace_bug_hunt.cpp) | **`● 录制轨迹` / L46** | **执行轨迹时间线 v2**、单行递归/循环采样、`goto comp == 2` / `changes fa[4]` / `watch comp`、快速 **重放** |

---

## CPH 全测与快捷键

| 快捷键 | 命令 | 作用 |
| --- | --- | --- |
| <kbd>F5</kbd> | `cpviz.debug` | 保存、编译（`-g -O0`）、接入 CPH / `.in` 输入并启动调试 |
| <kbd>Ctrl</kbd>+<kbd>F5</kbd> | `cpviz.run` | `-O2` 编译并运行当前样例（支持源文件目录 `freopen`），自动比对答案 |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> | `cpviz.runAll` | 一次 `-O2` 编译并并发评测全部 CPH / `.in` 样例，展示 `AC/WA/TLE/RE` 并支持一键调试失败样例 |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>→</kbd> / <kbd>←</kbd> | `cpviz.traceForward` / `traceBack` | 在执行轨迹时间线上单步前进 / 后退 |
| 命令面板 / **`⤢`** | `cpviz.openPanelTab` | 在编辑器标签页打开宽屏同步可视化面板 |

- **零等待读取 CPH**：自动定位 `.cph/*.prob`（支持自定义 `cph.general.saveLocation` 与 Windows 盘符大小写差异），按稳定样例 ID 记忆选择，每次启动实时读取最新内容。
- **贴近 OJ 的判题与崩溃解码**：支持 `token`（忽略多余空白与换行）、`exact`（严格逐行）与 `float`（相对/绝对误差 `cpviz.run.floatEps`）三种比对模式，并自动解码 Windows NTSTATUS 退出码（`SIGSEGV`、栈溢出、整数除零、`abort`）。

---

## 查询语言与轨迹命令速查

在面板底部查询栏（支持 Tab 自动补全与 `↑`/`↓` 历史记录）、调试控制台与监视窗口中均可使用：

| 写法 / 命令 | 说明 |
| --- | --- |
| `dist[u]`、`a[i][j].first`、`g[2]`、`::a[0]`、`mp[k]` | 无副作用索引（查询 `map` / `unordered_map` 绝不插入新键，支持变量下标与全局 `::` 消歧） |
| `dist[1..n]`、`ptr[0..15]` | 区间切片（支持数组、容器与裸指针，单次最多 50 项） |
| `pq.top()`、`st.size()`、`q.front()`、`v.back()`、`a.size() + b.size()` | 在 GDB 侧安全模拟常用成员方法，不调用被调程序 |
| `count(dist[1..n] != INF)`、`max(a)`、`min(a[l..r])`、`sum(a[0..9])`、`find(a, 7)` | 整块内存流式统计，大数组毫秒级返回结果 |
| `goto u == 4`、`goto dist[5] != INF` | 跳到条件首次成立的时间线步骤 |
| `changes dist[4]` | 列出该表达式每次变化的步数（点击直达） |
| `watch ans` / `unwatch ans` | 在时间线上固定一条变化菱形标记轨道 |
| `line 25` / `step 120` | 跳到第 25 行的下一次执行 / 直接跳转到第 120 步 |
| `record` / `replay` | 录制执行轨迹 / 确定性重放到时间线当前步进入真实调试现场 |

---

## 支持的数据结构

- **标准 STL 容器**：`vector`、`vector<bool>`、`array`、`deque`、`list`、`forward_list`、`set`、`multiset`、`map`、`multimap`、`unordered_set`、`unordered_map`、`priority_queue`、`stack`、`queue`、`pair`、`tuple`、`bitset`、`string`、`wstring`、`string_view`、`span`、`optional`、`variant`、`valarray`、`std::pmr::*`。
- **算法竞赛常用扩展**：`__gnu_pbds::tree`（平衡树）、`__gnu_pbds::gp_hash_table`、`__gnu_pbds::cc_hash_table`、`__int128` / `unsigned __int128`、原生数组与指针（支持结构体指针 `Node*` 展开与 `char*` 字符串预览）、自定义 `namespace` 全局变量。
- **无 Pretty-Printer 兜底**：即使系统 GDB 缺少 `libstdc++` Python 打印器，仍内置安全的底层节点直读解码器（带环检测与深度上限）。

---

## 设置项总表

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `cpviz.compiler.path` | `g++` | 编译器路径（自动搜索 `PATH` 与常见 MinGW / MSYS2 位置） |
| `cpviz.compiler.flags` | `-std=c++17 -g -O0 -Wall -Wextra` | 调试时的编译参数（自动确保包含 `-g`） |
| `cpviz.run.flags` | `-std=c++17 -O2 -Wall -Wextra` | `Ctrl+F5` 单测与 `Ctrl+Shift+F5` 批量评测的编译参数 |
| `cpviz.run.diffMode` | `token` | 答案比对模式：`token` / `exact` / `float` |
| `cpviz.run.floatEps` | `1e-6` | `float` 模式下允许的最大绝对/相对误差 |
| `cpviz.run.timeoutSeconds` | `5` | 单组样例运行超时时间（秒） |
| `cpviz.build.usePch` | `true` | 检测到 `<bits/stdc++.h>` 时自动构建并复用预编译头 `.gch` |
| `cpviz.build.dir` | 空 | 构建缓存目录（Windows 上系统临时目录含中文时自动使用 ASCII 目录） |
| `cpviz.compiler.stackSizeMB` | `256` | Windows 栈大小（MB，设为 `0` 禁用） |
| `cpviz.compiler.boundsCheck` | `false` | 越界检查模式（追加 `-D_GLIBCXX_ASSERTIONS`） |
| `cpviz.gdb.path` | 空 | GDB 路径，留空先找 `g++` 同目录再找 `PATH` |
| `cpviz.view.defaultCount` | `10` | 数组与容器默认每页展开项数（`1..200`） |
| `cpviz.view.sentinels` | `LLONG_MAX`、`INT_MAX`、`0x3f3f3f3f` 等 | 显示为 `∞` / `-∞` 的哨兵值列表 |
| `cpviz.trace.maxSteps` / `maxSeconds` | `50000` / `10` | 轨迹录制步数与时长上限 |
| `cpviz.trace.showHitCounts` | `true` | 轨迹回看时在行末显示执行次数（`×N`） |
| `cpviz.io.unbufferedStdout` | `true` | 调试时禁用 stdout 缓冲（关闭流同步后也生效） |
| `cpviz.f5Override` | `true` | 在 C/C++ 文件里接管 `F5` / `Ctrl+F5` / `Ctrl+Shift+F5` |

也可以在 `launch.json` 中使用 `"type": "cpviz"` 自定义调试配置（内置代码片段）。

---

## 从源码构建

需要 **Node.js 20+**、`g++` 以及带 Python 支持的 `gdb`：

```bash
git clone https://github.com/Binah-Dev/cp-visual-debugger.git
cd cp-visual-debugger
npm install
npm run typecheck
npm run vscode:prepublish
npm run package        # 生成 cp-visual-debugger-*.vsix
```

运行自动化回归测试：

```bash
npm test               # 8 套测试：DAP / GDB / 轨迹 / 控制器 / 运行 / CPH / v0.2.0 Host
npm run test:panel     # 62 项无头 Edge/Chrome 面板渲染与严格 CSP 回归检查
```

欢迎通过 [GitHub Issues](https://github.com/Binah-Dev/cp-visual-debugger/issues) 提交反馈或 Pull Request。

---

## 已知限制

- 只面向单线程 C/C++ 程序（符合绝大多数算法竞赛场景）。
- 实时调试必须使用 `-O0` 以避免变量被优化掉（`Ctrl+F5` 与 `Ctrl+Shift+F5` 单独使用 `-O2`）。
- 轨迹录制在 GDB 内逐行采样（每秒约数千步），适合样例规模的数据；大数据建议缩小输入或调高 `cpviz.trace.*`。
- Windows 下可执行文件与临时输入输出副本放在纯 ASCII 目录，保证源码放在中文或带空格路径时 GDB 也能稳定运行。

## 许可

[MIT](LICENSE.txt)

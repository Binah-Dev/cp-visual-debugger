# 更新记录 / Changelog

## 0.2.0

### English Highlights

- **Faster Compilation & Safe Incremental Cache**:
  - Added `-MMD` header dependency tracking + SHA-1 content cache (`0ms` rebuild when source and local headers are unchanged; immediate invalidation on any header edit).
  - Automatic `<bits/stdc++.h>.gch` precompiled header (`cpviz.build.usePch`, 2–3× faster cold builds) and linked `cpviz_io.o` (keeps user translation units clean).
  - LRU build directory eviction and precompiled Windows `cpviz_break.exe` interrupt helper.
- **One-Key CPH Batch Judge & OJ-Accurate Execution**:
  - Added **Compile & Run All CPH Cases** (`cpviz.runAll`, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd>): compiles once with `-O2` (`cpviz.run.flags`), runs all CPH / `.in` cases concurrently, displays per-case `AC / WA / TLE / RE` verdicts + diff previews in the panel, and lets you jump straight into debugging any failing case in 1 click.
  - Supports `token` / `exact` / `float` (`cpviz.run.diffMode`, `cpviz.run.floatEps`) output comparison, source-directory `cwd` for OI `freopen`, and Windows NTSTATUS crash decoding (`SIGSEGV`, Stack Overflow, Div/0, `abort`).
- **Debugger, GDB Python & Trace Engine Upgrades**:
  - Side-effect-free STL/PBDS expression evaluation (never mutates `std::map` / `unordered_map`), `NaN` / `±Inf` / `@@` JSON framing safety, single-line loop & single-line function tracing, and native GDB `ignore_count` fast-forward replay with divergence warnings.
  - Added `__gnu_pbds::tree`, `gp_hash_table`, `cc_hash_table`, `__int128`, `std::span`, `string_view`, `optional`, `variant`, `valarray`, expandable struct pointers (`Node*`), `namespace` globals, and printer-less direct container decoders.
  - Hardened GDB/MI timeouts, exact token matching, coalesced live panel refreshes (`stopSeq`), single-card view-shape switching, zero-sleep CPH reads, and C++14 digit separator (`1'000`) parsing.
- **Richer Visualizations & Wide Popout Tab**:
  - **Graph v2**: Circular / BFS-tree layout toggle, curved bidirectional & self-loop edges, pan/zoom, active `u → v` highlight, and live **Node Overlay** (`dist` / `vis` binding).
  - **2D DP Grid v2**: Sticky headers, `(i, j)` crosshair, percentile heatmap, Transpose (`T`), and scalar `0b` binary + popcount toggle.
  - **1D / Tree / Heap / String / Bitset**: 1-indexed binary/segment tree (`树(1-idx)`), `priority_queue` `大根堆`/`小根堆` heap trees, KMP character grid (`字符格`), compact `bitset` strip, **Timeline v2** zoom/play/watch jumps, and synced **Editor Tab Popout** (`cpviz.openPanelTab`).

### 简体中文更新

- **编译提速与增量缓存**：
  - 引入基于 `-MMD` 头文件依赖与内容 SHA-1 的安全增量编译缓存，源码与本地头文件均未变动时毫秒级跳过重编，头文件修改立即失效重编。
  - 自动检测 `#include <bits/stdc++.h>` 并构建预编译头（`.gch`，可通过 `cpviz.build.usePch` 控制），冷编提速约 2–3 倍；调试 I/O 改为链接式 `cpviz_io.o`，不再污染用户源码编译单元。
  - 自动按 LRU 清理过期构建目录，Windows 暂停改为预编译轻量 `cpviz_break.exe`。
- **一键批量评测与真实 OJ 体验**：
  - 新增 `CP: 编译并运行全部 CPH 样例`（<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd>），一次 `-O2` 编译并并发执行全部 CPH / `.in` 样例，在面板展示每组样例 `AC / WA / TLE / RE` 判定、耗时、首处差异，并支持一键切换到任意 WA/RE 样例直接调试。
  - `Ctrl+F5` 与批量评测默认使用独立的 `cpviz.run.flags`（`-O2`）、以源文件所在目录为工作目录（兼容 OI `freopen`），支持 `token` / `exact` / `float` 比对模式与 Windows NTSTATUS 崩溃原因解码（SIGSEGV / 栈溢出 / 除零 / abort）。
- **调试器、GDB Python 与轨迹引擎升级**：
  - 修复 GDB/MI 请求超时、精确 token 匹配、`stdin` 断管防护与 Windows 进程树快速清理；合并停下后的重复面板刷新（`stopSeq`）；切换数组/网格/图视图改为单卡片增量拉取。
  - 无副作用 STL/PBDS 查询（绝不因 `mp[k]` 意外插键），支持 `__gnu_pbds` 平衡树与哈希表、`__int128`、`std::span` / `string_view` / `optional` / `variant` / `valarray` 与结构体指针展开；支持单行循环/递归录制与基于 `ignore_count` 的高速确定性重放（含偏差告警）；去除 CPH 650ms 固定等待，支持 C++14 数字分隔符（`1'000`）。
- **可视化画布与宽屏弹出标签页**：
  - 支持 `CP: 在编辑器标签页打开可视化面板` 独立宽屏同步视图。
  - 强化邻接表图画布（环形/分层树布局、双向弯边/自环、节点数组叠加层、缩放平移）、二维 DP 热力图（冻结表头、`(i, j)` 十字准星、转置）、一维线段树（`树(1-idx)`）、大小根堆树、KMP 字符格、紧凑 `bitset`、`0b` 状压二进制与时间线 v2。

## 0.1.5

- 精简侧栏初始说明，补充按钮、输入来源、查询和时间线的操作提示。
- 明确重新启动、继续执行、历史回看和按录制输入重放的区别。
- CPH 未填预期输出时明确说明未比对；未手动选择输入时显示“自动识别”。
- 编译失败按实际诊断指向“问题”或编译输出，保留无法启动编译器等原始原因；工具链检查不再忽略缺失的 g++。
- 修正快捷键与 `freopen` 的说明，避免误导关闭 F5 接管或使用 CPH 输入的用户。

## 0.1.4

- 默认接入当前源文件的 CPH 样例，首次使用第一条，输入选择器可切换并按样例 ID 记忆。
- 每次调试、录制和运行重读 CPH 已保存的输入；重放保留录制快照。Ctrl+F5 可比对 CPH 的预期输出。
- 支持 CPH 自定义保存目录和 Windows 路径大小写差异，核对源文件路径以排除迁移遗留的同名旧数据。
- 更改 CPH 保存目录后同步读取新位置；删除全部样例时不复用旧哈希文件，读取期间样例重排后显示实际编号。

## 0.1.3

- 修复循环体局部数组重建后混入上一轮历史值，以及 STL 容器缩短、清空后仍显示失效下标的问题。
- 轨迹条件比较保留 64 位整数精度；显示为 ∞ 的整数同时保留原始数值供条件定位。
- GDB 即时暂停命令使用独立 token，避免错误完成其他排队请求。
- 完整读取大于 4 MiB 的程序输出，并保留跨读取边界的 UTF-8 字符。
- 重放开始时同步清空侧栏输出，避免在尚未执行输出语句时显示上一轮录制结果。
- 实时输出设置对关闭 C/C++ 流同步后的 `cout` 也生效。
- 快速翻页只采用该变量最近一次请求的结果；切到历史轨迹后，迟到的实时刷新不再覆盖当前视图。
- 每次新调试首次停下时打开 CP-VIZ 侧栏，后续单步保留用户选择的栏目。
- 修复长变量名撑宽侧栏、矮侧栏查询框被输出挤出窗口的问题。
- 限制面板输出缓存为最近 200,000 字符，显示末尾 20,000 字符并标注截取；完整输出仍保存在构建目录的 `output.txt`。

## 0.1.2

- CP-VIZ 默认显示在左侧边栏，活动栏提供独立图标。
- 适配窄侧边栏布局：变量区域独立滚动，输出和查询栏保持可用。

## 0.1.1

- 变量面板按局部／全局分区，再区分标量、原生数组和 STL，支持折叠。
- 录制下标时不再执行自增、自减、赋值、函数调用和自定义运算符，避免改变程序行为。这些表达式会跳过自动采样，普通无副作用下标仍可记录。
- 轨迹区分变量作用域、函数调用实例和递归层，修复同名数组串值；支持 `::a[0]` 查询全局数组。
- 修改全局变量使用实际符号定位，不会误改同名局部变量。
- 每次录制重新构建并读取当前样例；新会话清理旧轨迹，异步旧数据不能覆盖新会话。
- 取消缺少头文件依赖检查的编译缓存，保证头文件修改生效；每次启动都会编译。
- 未解析断点正确显示为待解析，只有这类断点时仍停在 main。
- 调用栈分页先检查实际深度，读取末尾以外的页返回空列表，修复原生调试中的 Not enough frames 报错。
- 修复自定义每页项数后的跳项、网格与 map 高亮被 CSP 拦截、堆后续页的错误父子关系。
- 在关联的样例输入文件中按 F5，可保存样例并重新调试原源文件。

## 0.1.0

第一个版本。

- 一键编译调试当前 C/C++ 文件，自动接入同名 `.in` 样例输入，编译错误进问题面板。
- 自研调试适配器（GDB/MI）：断点、条件断点、单步、跳出、暂停、调用栈、修改变量。
- 大数组与容器默认只展开前 10 项，其余分段按需读取；哨兵值显示为 ∞。
- STL 容器显示为逻辑结构；CP-VIZ 面板把数组画成带下标指针的格子，堆画成树，二维数组画成网格，邻接表画成图。
- 查询语言：区间 `a[l..r]`、成员函数 `.size()` / `.top()`、统计 `count` / `max` / `min` / `sum` / `find`。
- 执行轨迹录制与时间线回看，`goto` / `changes` / `watch` / `line`，行执行次数，确定性重放到任意步。
- 编译并运行（Ctrl+F5），自动比对 `.out` / `.ans`。
- Windows：栈开到 256 MB，中文路径自动绕开，信号给出中文原因。

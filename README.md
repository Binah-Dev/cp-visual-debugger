# CP Visual Debugger：算法题一键调试与可视化

[![Release](https://img.shields.io/github/v/release/Binah-Dev/cp-visual-debugger)](https://github.com/Binah-Dev/cp-visual-debugger/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%3E%3D1.85.0-007ACC.svg)](https://code.visualstudio.com/)

为写 C++ 算法题的人设计的 VS Code 调试器。打开 `.cpp` 按 F5 就能调试当前文件，样例输入自动接到标准输入；20 万项的全局数组展开也不会卡；STL 容器画成你脑子里的样子；还能把整个执行过程录下来，拖着时间线回看逻辑是在哪一步走偏的。

底层是 MinGW-w64 / GCC + GDB。插件自带调试适配器和一个在 GDB 里运行的 Python 扩展，不依赖微软的 C/C++ 扩展。

点击左侧活动栏的 **CP-VIZ** 图标即可打开可视化侧边栏。变量按“局部／全局 → 标量／原生数组／STL”分组；同名变量的实时修改和轨迹记录都按作用域区分。编辑关联的样例输入文件时，按 F5 会保存样例并重新调试原源文件。

## 功能

**一键编译调试与批量评测。** 在 C/C++ 文件里按 <kbd>F5</kbd>：保存、用 `g++ -g -O0` 编译当前文件（支持 `-MMD` 头文件安全缓存与 `<bits/stdc++.h>` 预编译头加速）、接入样例输入、停在断点（没有断点时停在 `main`）。编译错误进“问题”面板。选择过的输入会被记住，点侧栏或状态栏的「输入」可以改。<kbd>Ctrl</kbd>+<kbd>F5</kbd> 使用 `-O2` 编译并运行当前样例，支持 `token` / `exact` / `float` 答案比对；<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd> 一次编译并发运行全部 CPH 样例，面板展示 AC/WA/TLE/RE 判定并支持一键调试失败样例。需要宽屏看网格或图时，可运行「CP: 在编辑器标签页打开可视化面板」或在面板标题栏一键弹出。

**搭配 CPH。** 没有手动指定输入时，默认读取当前源文件的 CPH 第一条样例，无需另建 `.in`。点击「输入」可切换到其他 CPH 样例，选择按样例 ID 记忆；每次调试、录制或运行都会重新读取 CPH 保存的最新内容。支持 CPH 自定义保存目录，并按源文件路径区分迁移前后的同名数据。CPH 的卡片选中状态没有公开接口，CP-VIZ 使用自己记住的选择；重放保持录制当时的输入快照。没有 CPH 样例时，继续使用 `.in`、剪贴板或无输入。

**大数组不卡死。** 程序停下时只取变量的名字、类型和长度。数组和容器默认只展开前 10 项（可配置），剩下的放在一个 `[10..199999]` 节点里分段读取。连续存储的数组整块读内存，翻到第 199990 项和看第 0 项一样快。`LLONG_MAX`、`0x3f3f3f3f` 这类“无穷大”显示成 `∞`。

**STL 看得懂。** `vector`、`array`、`deque`、`list`、`set`、`map`、`unordered_*`、`priority_queue`、`stack`、`queue`、`pair`、`tuple`、`bitset`、`string`、结构体都显示成逻辑结构，不再是 `_M_impl`。CP-VIZ 面板里：数组画成格子，并在下面标出 `i`、`u`、`v` 这些下标变量指向哪里；堆画成树；二维数组和 `vector<vector<int>>` 画成可平移的网格（颜色深浅表示大小）；邻接表 `vector<int> g[N]` 可以切换成图；本步变化的值高亮。

**所有变量都能查。** 面板底部的查询栏、调试控制台、监视窗口都支持：

| 写法 | 含义 |
| --- | --- |
| `dist[u]`、`a[i][j].first`、`g[2]` | 下标可以是变量，`vector` 下标不需要程序里实例化过 `operator[]` |
| `dist[1..n]` | 区间，单次最多 50 项 |
| `pq.top()`、`st.size()`、`q.front()`、`v.back()` | 常用成员函数，在 GDB 里模拟，不调用被调程序 |
| `count(dist[1..n] != INF)`、`max(a)`、`min(a[l..r])`、`sum(a[0..9])`、`find(a, 7)` | 对整个数组做统计，只回传结果 |

**流程定位：执行轨迹时间线。** 点「录制轨迹」，程序会用同一输入从头跑一遍，逐行记录执行过程。录完后在 CP-VIZ 面板顶部出现时间线：柱子高度表示代码嵌套深度，一眼能看出循环跑了几轮；拖动或用方向键回到任意一步，编辑器同步高亮那一行，行末显示到这一步为止每行执行了几次、这一行涉及的变量值。查询栏里：

| 命令 | 作用 |
| --- | --- |
| `goto u == 4`、`goto dist[5] != INF` | 跳到条件第一次成立的那一步 |
| `changes dist[4]` | 列出它每次被改的步，点击跳转 |
| `watch ans` | 在时间线上加一行，每个菱形是一次变化 |
| `line 25` | 跳到第 25 行的下一次执行 |

轨迹记录的是：标量变量、容器大小、以及源码里出现过的下标位置（例如第 25 行写了 `dist[v] = …`，就会记下这一行执行前后 `dist[v]` 的值）。需要任意变量时，点「重放到此步」：插件用同一输入重新运行，静默数到第 k 步停下，你得到一个真实的调试现场，可以查任何东西、继续单步。

自动采样不会执行 `a[i++]`、`a[f()]` 等有副作用的下标或自定义运算符，这些单元格可能没有历史记录；可以在停下后查询。每次新录制都会重新编译并保存当前样例，头文件修改也会生效。历史轨迹绑定生成它的调试会话，启动新会话时清理，避免混用不同程序的记录。查询 `::a[0]` 可以明确选择同名全局数组。

**其他细节。** Windows 下自动把栈开到 256 MB，深递归不会在本地莫名崩溃。段错误、除零、`abort` 停下时给出中文的常见原因。死循环时按暂停能看到卡在哪一行。可选的越界检查模式（`-D_GLIBCXX_ASSERTIONS`）让 `vector` 越界立刻停在出错行。

## 安装方法

前往 [GitHub Releases](https://github.com/Binah-Dev/cp-visual-debugger/releases) 下载最新版本的 `cp-visual-debugger-0.2.0.vsix`，使用以下任一方式安装：

- **VS Code 界面安装**：打开扩展侧栏（<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>）→ 右上角 `···` → **从 VSIX 安装…** → 选择下载的 `.vsix` 文件。
- **命令行安装**：

```bash
code --install-extension cp-visual-debugger-0.2.0.vsix
```

## 环境要求

需要 g++ 和**带 Python 支持的 GDB**。Windows 上推荐 MSYS2 的 UCRT64 工具链：装好 MSYS2 后在 UCRT64 终端运行 `pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-gdb`，再把 `C:\msys64\ucrt64\bin` 加入 PATH。完整步骤在命令面板运行「CP: 检查 g++ / GDB 工具链」后点「查看安装说明」。

一些老版本 IDE 自带的 MinGW（例如部分 Dev-C++ / TDM-GCC 版本）里的 GDB 没有 Python，插件会提示更换。

## 快速开始

1. 打开一个 `.cpp` 文件，在 CPH 中准备样例，或在同目录放同名 `.in`。有 CPH 样例时默认使用第一条；点击「输入」可以切换。
2. 在想看的行左边点一下设断点，按 <kbd>F5</kbd>。
3. 点击左侧活动栏的 **CP-VIZ** 图标看可视化；在查询栏输入 `help` 看全部写法。也可以在命令面板运行「CP: 打开可视化面板」。
4. 想知道“怎么走到这一步的”，点「录制轨迹」，然后拖时间线。

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `cpviz.compiler.path` | `g++` | 编译器路径 |
| `cpviz.compiler.flags` | `-std=c++17 -g -O0 -Wall -Wextra` | 调试时的编译参数 |
| `cpviz.run.flags` | `-std=c++17 -O2 -Wall -Wextra` | 运行与批量评测的编译参数 |
| `cpviz.run.diffMode` | `token` | 比对模式（`token` / `exact` / `float`） |
| `cpviz.run.floatEps` | `1e-6` | 浮点比对允许误差 |
| `cpviz.build.usePch` | `true` | 自动预编译 `<bits/stdc++.h>` 加速编译 |
| `cpviz.compiler.stackSizeMB` | `256` | Windows 栈大小 |
| `cpviz.compiler.boundsCheck` | `false` | 越界检查模式 |
| `cpviz.gdb.path` | 空 | GDB 路径，留空自动查找 |
| `cpviz.view.defaultCount` | `10` | 默认展开项数 |
| `cpviz.view.sentinels` | `LLONG_MAX` 等 | 显示为 ∞ 的值 |
| `cpviz.trace.maxSteps` / `maxSeconds` | `50000` / `10` | 录制上限 |
| `cpviz.f5Override` | `true` | C/C++ 文件里 F5 / Ctrl+F5 / Ctrl+Shift+F5 由插件接管 |

也可以在 `launch.json` 里写 `"type": "cpviz"` 的配置（输入 `CP Visual Debugger` 有代码片段）。

## 已知限制

只支持单线程程序（算法题基本都是）。必须用 `-O0` 调试，开优化后变量会被优化掉。轨迹录制在 GDB 里逐行进行，速度大约每秒几千步，适合样例规模的数据；大数据请缩小输入，或在设置里调高上限。Windows 版 GDB 对含中文的路径支持不好，所以插件把可执行文件和输入输出副本放在只含英文的临时目录里，你的源码可以放在任何地方。

## 从源码构建

需要 Node.js 20+、`g++` 以及带 Python 支持的 `gdb`：

```bash
git clone https://github.com/Binah-Dev/cp-visual-debugger.git
cd cp-visual-debugger
npm install
npm run typecheck
npm run vscode:prepublish
npm run package        # 生成 cp-visual-debugger-*.vsix
```

运行测试：

```bash
npm test               # DAP / GDB / 轨迹 / 控制器 / CPH 回归测试
npm run test:panel     # 面板 Webview 渲染与 CSP 回归测试（需 Edge 或 Chrome）
```

## 许可

MIT

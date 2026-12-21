# CP-VIZ v0.2.0 Interactive Examples / 交互式可视化示例集

[English](#english) | [简体中文](#简体中文)

---

<a id="english"></a>

## English

Each example below is a self-contained C++17 competitive programming solution paired with matching `.in` and `.out` sample files. CP-VIZ automatically picks up the same-named `.in` file when you press **`F5`** (Debug) or **`Ctrl+F5`** (Compile & Run with `.out` diffing), and you can also click **`● 录制轨迹`** to record an execution timeline.

### Quick Walkthrough Table

| Example | Sample Files | Suggested Breakpoint(s) | What to Click & Try in CP-VIZ v0.2.0 |
| :--- | :--- | :--- | :--- |
| **[`dijkstra_graph.cpp`](dijkstra_graph.cpp)**<br>Dijkstra Shortest Path | [`dijkstra_graph.in`](dijkstra_graph.in)<br>[`dijkstra_graph.out`](dijkstra_graph.out) | **Line 46**<br>(`dist[v] = dist[u] + w;`) | 1. Expand **`g`** in **Graph (`图`)** view (auto 1-indexed, curved bidirectional `2↔3` edge, active `u→v` highlight).<br>2. Select **`dist`** (or **`vis`**) in the **Node Overlay** dropdown to render node distance badges & colors.<br>3. Try switching **环形 (Circle)** ↔ **分层树 (BFS Tree)** layout and pan/zoom.<br>4. Inspect **`pq`** (automatic **`小根堆` Min-Heap** SVG with diff highlight) and **`dist[]`** (`∞` sentinels + `u`/`v` pointers). |
| **[`knapsack_dp.cpp`](knapsack_dp.cpp)**<br>0/1 Knapsack 2D DP + Bitmask | [`knapsack_dp.in`](knapsack_dp.in)<br>[`knapsack_dp.out`](knapsack_dp.out) | **Line 31** (`dp[i][j] = cand;`)<br>**Line 47** (`mask \|= ...;`) | 1. Inspect **`dp`** in **2D Grid (`网格`)** view: sticky headers, **`(i, j)` crosshair**, diverging heatmap, `-∞` sentinel cells, and `old → new` diff tooltips.<br>2. Click **`转置 (T)`** to swap item/capacity axes.<br>3. At **Line 47**, click **`0b`** on scalar **`mask`** to inspect chosen items as a binary bitmask (`0b11001`, popcount = `3`). |
| **[`segtree_kmp.cpp`](segtree_kmp.cpp)**<br>Segment Tree, KMP & Bitset | [`segtree_kmp.in`](segtree_kmp.in)<br>[`segtree_kmp.out`](segtree_kmp.out) | **Line 35** (`tr[p] = ...;`)<br>**Line 70** (`pi[i] = j;`) | 1. At **Line 35**, click **`树(1-idx)`** on **`tr`** to view the 1-indexed Segment Tree as a binary tree SVG, and check **`used`** (`bitset<32>` compact bit-strip + popcount + `{setBits}`).<br>2. At **Line 70**, click **`字符格`** on **`s`** to visualize KMP character indices with live **`i` / `j`** pointers alongside **`pi[]`**. |
| **[`trace_bug_hunt.cpp`](trace_bug_hunt.cpp)**<br>DSU Connectivity & Trace Timeline | [`trace_bug_hunt.in`](trace_bug_hunt.in)<br>[`trace_bug_hunt.out`](trace_bug_hunt.out) | No breakpoint needed<br>(or **Line 46**) | 1. Click **`● 录制轨迹`** to record the full run (notice single-line `find()` and single-line `for` init loops are fully traced!).<br>2. In the Query bar, try: `watch comp`, `watch fa[4]`, `changes comp`, and `goto comp == 2`.<br>3. Drag/zoom **Timeline v2**, use **`▶` Play/Pause**, then click **`重放到此步`** for instant `ignore_count` fast-forward replay. |

### Quick Tip
- Click **`⤢`** in the CP-VIZ toolbar to pop out the panel into a wide **Editor Tab** when viewing large graphs, 2D DP tables, or timelines.
- Try read-only queries in the Query bar while paused: `dist[1..7]`, `count(dist == INF)`, `max(dp[5][0..9])`, `pq.top()`, `tr[1..15]`.

---

<a id="简体中文"></a>

## 简体中文

下面 4 个示例均为独立的 C++17 算法竞赛题解代码，并附带对应的 `.in` 输入与 `.out` 预期输出文件。在 VS Code 中打开任意 `.cpp` 文件后，按 **`F5`**（编译并调试）或 **`Ctrl+F5`**（编译并运行且自动比对 `.out`）即可自动接入同名 `.in` 样例；点击 **`● 录制轨迹`** 可直接录制执行时间线。

### 示例速览与体验指南

| 示例文件 | 样例文件 | 推荐断点行 | 在 CP-VIZ v0.2.0 中推荐体验的功能 |
| :--- | :--- | :--- | :--- |
| **[`dijkstra_graph.cpp`](dijkstra_graph.cpp)**<br>Dijkstra 最短路 | [`dijkstra_graph.in`](dijkstra_graph.in)<br>[`dijkstra_graph.out`](dijkstra_graph.out) | **第 46 行**<br>(`dist[v] = dist[u] + w;`) | 1. 以**图 (`图`)** 视图查看 **`g`**（自动识别 1-indexed、弯曲双向边 `2↔3`、当前 `u→v` 边高亮）。<br>2. 在图卡片的**节点叠加 (Overlay)** 下拉框选择 **`dist`**（或 **`vis`**），直接在图节点上显示最短路徽章与颜色。<br>3. 切换 **环形** / **分层树 (BFS)** 布局并缩放拖拽。<br>4. 观察 **`pq`** 的 **`小根堆`** 树形图与更新高亮，以及 **`dist[]`** 的 `∞` 哨兵和 `u`/`v` 下标指针。 |
| **[`knapsack_dp.cpp`](knapsack_dp.cpp)**<br>0/1 背包二维 DP 与状压回溯 | [`knapsack_dp.in`](knapsack_dp.in)<br>[`knapsack_dp.out`](knapsack_dp.out) | **第 31 行** (`dp[i][j] = cand;`)<br>**第 47 行** (`mask \|= ...;`) | 1. 以**网格 (`网格`)** 视图查看 **`dp`**：粘性行列头、**`(i, j)` 十字准星高亮**、分歧色热力图、`-∞` 不可达状态与悬停 `旧值 → 新值` 提示。<br>2. 点击 **`转置 (T)`** 一键转置行列。<br>3. 停在**第 47 行**时，点击标量 **`mask`** 旁的 **`0b`** 按钮，以二进制状压视图 (`0b11001`, `pop=3`) 查看已选物品集合。 |
| **[`segtree_kmp.cpp`](segtree_kmp.cpp)**<br>线段树、KMP 与 Bitset | [`segtree_kmp.in`](segtree_kmp.in)<br>[`segtree_kmp.out`](segtree_kmp.out) | **第 35 行** (`tr[p] = ...;`)<br>**第 70 行** (`pi[i] = j;`) | 1. 停在**第 35 行**时，点击 **`tr`** 卡片上的 **`树(1-idx)`** 将一维线段树数组渲染为二叉树 SVG，并查看 **`used`**（`bitset<32>` 紧凑位条 + 置位总数 + `{setBits}`）。<br>2. 停在**第 70 行**时，点击字符串 **`s`** 的 **`字符格`** 按钮，结合 `i`/`j` 下标指针与 **`pi[]`** 直观观察 KMP 失配回跳。 |
| **[`trace_bug_hunt.cpp`](trace_bug_hunt.cpp)**<br>并查集连通性与轨迹排错 | [`trace_bug_hunt.in`](trace_bug_hunt.in)<br>[`trace_bug_hunt.out`](trace_bug_hunt.out) | 无需断点<br>（或**第 46 行**） | 1. 直接点击顶栏 **`● 录制轨迹`**（v0.2.0 完整支持单行递归函数 `find()` 与单行 `for` 初始化循环）。<br>2. 在查询栏依次输入：`watch comp`、`watch fa[4]`、`changes comp`、`goto comp == 2`。<br>3. 缩放/拖动**时间线 v2** 或点击 **`▶` 自动播放**，再点击 **`重放到此步`** 体验基于单断点 `ignore_count` 的极速确定性重放。 |

### 使用小贴士
- 查看较大的图、二维 DP 表格或时间线时，可点击顶栏 **`⤢`** 将 CP-VIZ 面板弹出到宽屏**编辑器标签页**。
- 暂停调试时，可在查询栏输入无副作用查询：`dist[1..7]`、`count(dist == INF)`、`max(dp[5][0..9])`、`pq.top()`、`tr[1..15]`。

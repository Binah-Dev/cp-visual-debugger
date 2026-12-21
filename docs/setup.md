# 安装 g++ 和 GDB（Windows / Linux / macOS）

[English](setup.en.md) | [简体中文](setup.md)

CP Visual Debugger 需要 g++ 和**带 Python 支持的 GDB**。Windows 上推荐 **MSYS2 UCRT64**（或免安装的 **WinLibs MinGW-w64** 压缩包，https://winlibs.com ），两者都自带支持 Python 的 GDB 和 libstdc++ 打印器。

## 1. 安装 MSYS2

到 https://www.msys2.org 下载安装包，按默认路径装到 `C:\msys64`。

## 2. 安装编译器和调试器

从开始菜单打开 **MSYS2 UCRT64**（注意不是 MSYS2 MSYS），运行：

```
pacman -Syu
pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-gdb
```

第一条命令可能要求关闭窗口后重新打开再运行一次，照做即可。

## 3. 加入 PATH

把 `C:\msys64\ucrt64\bin` 加到系统环境变量 PATH 里（设置 → 系统 → 关于 → 高级系统设置 → 环境变量）。然后**完全关闭并重新打开 VS Code**。

在新开的终端里检查：

```
g++ --version
gdb --version
```

## 4. 在 VS Code 里确认

命令面板（Ctrl+Shift+P）运行「CP: 检查 g++ / GDB 工具链」。确认 g++、GDB 的路径正确，并且 GDB 显示“Python 可用”。如果提示缺少工具，按提示设置 `cpviz.compiler.path` 或 `cpviz.gdb.path`，再重新检查。首次使用时，编译运行一个小样例，确认能够正常输出。

## 常见问题

**提示“这个 GDB 没有编译 Python 支持”。** 你的 PATH 里排在前面的是别的 MinGW（常见于 Dev-C++、CodeBlocks、老版本 TDM-GCC 自带的）。把 `C:\msys64\ucrt64\bin` 移到 PATH 最前面，或者在设置 `cpviz.gdb.path` 里直接填 `C:\msys64\ucrt64\bin\gdb.exe`。

**源码放在中文或带空格的目录里。** 可以。插件会把可执行文件、输入输出副本放在只含英文的临时目录（默认在系统临时目录下的 `cpviz` 文件夹；如果临时目录本身含中文，就用 `C:\cpviz-tmp`）。也可以在设置 `cpviz.build.dir` 里指定。

**程序里写了 `freopen("in.txt", "r", stdin)`。** 在「编译并运行」（Ctrl+F5）与批量评测（Ctrl+Shift+F5）下，程序以源文件所在目录为工作目录，不设置 `CPVIZ_STDIN`，因此同目录的 `freopen` 文件可直接读取。在调试模式下（F5 / 录制），若已选择 CPH 样例、文件或剪贴板输入，再次调用 `freopen` 会覆盖插件接入的输入；若将输入选为「无输入」，调试工作目录也会指向源文件所在目录。如需同时兼容调试面板选输入与裸跑文件输入，可在 `main` 开头写：

```cpp
if (!std::getenv("CPVIZ_STDIN")) {
    std::freopen("in.txt", "r", stdin);
}
```

`std::getenv` 需要包含 `<cstdlib>`，`std::freopen` 需要包含 `<cstdio>`。插件运行程序时会设置 `CPVIZ_STDIN`，因此会保留面板选择的输入。插件也是本地编译，常见的 `#ifndef ONLINE_JUDGE` 无法区分这两种启动方式。

**录制很慢或者录不完。** 录制是在 GDB 里逐行执行，适合样例规模的数据。可以把输入改小，或者在设置里调大 `cpviz.trace.maxSteps` / `cpviz.trace.maxSeconds`。

**按暂停没有反应。** 少数 Windows 版 GDB 不支持异步模式，插件会改用 Windows 的 DebugBreakProcess 让程序停下，需要一两秒。

## Linux / macOS

Linux 上安装发行版的 `g++` 和 `gdb` 即可（Ubuntu：`sudo apt install g++ gdb`）。macOS 上 Apple 的 clang 不带 GDB，需要用 Homebrew 安装 `gcc` 和 `gdb`，并按 Homebrew 的说明给 gdb 签名；推荐在 Windows 或 Linux 上使用。

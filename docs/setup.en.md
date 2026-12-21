# Toolchain Setup Guide (g++ & Python-Enabled GDB)

[English](setup.en.md) | [简体中文](setup.md)

CP Visual Debugger requires **`g++`** and a **Python-enabled `gdb`** (GDB built with Python 3 support) so it can inspect STL/PBDS containers and record execution traces cleanly.

---

## Windows

Choose either **MSYS2 UCRT64** (recommended) or **WinLibs MinGW-w64** (portable zip, no package manager needed). Both ship GCC + Python-enabled GDB + `libstdc++` pretty-printers.

### Option A: MSYS2 UCRT64 (Recommended)

1. Download and install MSYS2 from https://www.msys2.org (default path: `C:\msys64`).
2. Open **MSYS2 UCRT64** from the Start Menu (not MSYS2 MSYS) and run:

   ```bash
   pacman -Syu
   pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-gdb
   ```

   *(If `pacman -Syu` asks to close and reopen the terminal, reopen MSYS2 UCRT64 and run the second command.)*
3. Add `C:\msys64\ucrt64\bin` to your Windows **PATH** environment variable, then **completely restart VS Code**.

### Option B: WinLibs MinGW-w64 (Portable Zip)

1. Download a GCC + GDB UCRT or MSVCRT archive from https://winlibs.com.
2. Extract to an ASCII path such as `C:\mingw64` and add `C:\mingw64\bin` to **PATH**.
3. Restart VS Code.

### Verify in Terminal & VS Code

Open a fresh terminal and verify:

```bash
g++ --version
gdb --version
gdb -batch -ex "python import sys; print(sys.version)"
```

Then in VS Code, press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> and run **`CP: 检查 g++ / GDB 工具链`**. Confirm both `g++` and `GDB` are detected and GDB reports **Python 可用** (Python available). If an older MinGW takes precedence in `PATH`, set `cpviz.compiler.path` and `cpviz.gdb.path` directly to your new toolchain's `g++.exe` and `gdb.exe`.

---

## Linux

Install `g++` and `gdb` from your distribution packages (most distros ship Python 3 support in GDB by default):

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y g++ gdb

# Fedora
sudo dnf install -y gcc-c++ gdb

# Arch Linux
sudo pacman -S gcc gdb
```

---

## macOS

Apple's Clang toolchain does not include GDB. Install GCC and GDB via Homebrew:

```bash
brew install gcc gdb
```

Follow Homebrew's `brew info gdb` instructions to code-sign `gdb` (required by macOS security policy), then set `cpviz.compiler.path` (e.g. `/opt/homebrew/bin/g++-14`) and `cpviz.gdb.path` in VS Code settings. *(For the smoothest competitive programming experience with GDB, Windows MSYS2/WinLibs or Linux is recommended.)*

---

## FAQ

**“This GDB was not compiled with Python support.”**
An older MinGW (such as Dev-C++, Code::Blocks, or TDM-GCC) is earlier in your `PATH`. Move `C:\msys64\ucrt64\bin` to the top of `PATH`, or explicitly set `cpviz.gdb.path` to `C:\msys64\ucrt64\bin\gdb.exe`.

**Can my `.cpp` files live in folders with spaces or Chinese/Unicode characters?**
Yes. CP-VIZ compiles executables and stores temporary I/O copies inside an ASCII build directory (your system temp folder if ASCII, or `C:\cpviz-tmp` / `C:\Users\Public\cpviz-tmp` on Windows). You can also customize `cpviz.build.dir`.

**My solution uses `freopen("in.txt", "r", stdin)`.**
- Under **Run** (<kbd>Ctrl</kbd>+<kbd>F5</kbd>) and **Batch Judge** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F5</kbd>), CP-VIZ runs the executable with your source file's directory as the working directory and does **not** set `CPVIZ_STDIN`, so local `freopen` files work out of the box.
- Under **Debug / Record** (<kbd>F5</kbd>), if you pick a CPH case, `.in` file, or clipboard input, calling `freopen` inside `main` will override it. Selecting **No input** (`不需要输入`) also sets the working directory to your source directory. To support both seamlessly, guard your `freopen` with:

```cpp
#include <cstdio>
#include <cstdlib>

if (!std::getenv("CPVIZ_STDIN")) {
    std::freopen("in.txt", "r", stdin);
}
```

**Why does pausing an infinite loop take ~1 second on Windows?**
Some Windows GDB builds lack async interrupt support; CP-VIZ falls back to a tiny precompiled Win32 `DebugBreakProcess` helper (`cpviz_break.exe`) to break into the running inferior reliably.

**Trace recording hits the step or time limit.**
Trace recording steps line-by-line inside GDB (~thousands of steps/sec). Use smaller inputs when tracing, or raise `cpviz.trace.maxSteps` / `cpviz.trace.maxSeconds` in Settings.

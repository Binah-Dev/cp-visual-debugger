// 编译当前文件。不依赖 vscode。支持 -MMD 头文件依赖缓存、<bits/stdc++.h> PCH、链接式 cpviz_io.o 与 LRU 清理。
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface Diag { file: string; line: number; col: number; severity: 'error' | 'warning' | 'note'; message: string; }

export interface BuildOptions {
  sourceFile: string;
  compiler: string;
  flags: string[];
  buildDir: string;
  buildRoot?: string;
  outputName?: string;
  boundsCheck?: boolean;
  ioHeader?: boolean;
  usePch?: boolean;
  force?: boolean;
}

export interface BuildResult {
  ok: boolean;
  exe: string;
  output: string;
  diagnostics: Diag[];
  skipped: boolean;
  usedPch?: boolean;
  command: string;
  ms: number;
}

const IO_CPP_SRC = `// 由 CP Visual Debugger 生成：链接式 I/O 初始化，不污染用户源码的 #include。
#include <cstdio>
#include <cstdlib>
#include <iostream>
namespace cpviz_io_detail {
static std::ios_base::Init cpviz_ios_init;
struct Init {
    Init() {
        if (const char* p = std::getenv("CPVIZ_STDIN")) if (*p) std::freopen(p, "r", stdin);
        if (const char* p = std::getenv("CPVIZ_STDOUT")) if (*p) {
            std::freopen(p, "w", stdout);
            if (std::getenv("CPVIZ_UNBUFFERED")) {
                std::setvbuf(stdout, nullptr, _IONBF, 0);
                std::cout.setf(std::ios_base::unitbuf);
            }
        }
    }
};
static Init cpviz_io_init_instance;
}
`;

const IO_C_SRC = `/* 由 CP Visual Debugger 生成：链接式 I/O 初始化 */
#include <stdio.h>
#include <stdlib.h>
__attribute__((constructor)) static void cpviz_io_init(void) {
    const char* p = getenv("CPVIZ_STDIN");
    if (p && *p) freopen(p, "r", stdin);
    p = getenv("CPVIZ_STDOUT");
    if (p && *p) { freopen(p, "w", stdout); if (getenv("CPVIZ_UNBUFFERED")) setvbuf(stdout, NULL, _IONBF, 0); }
}
`;

const IO_HEADER_FALLBACK = `#pragma once\n` + IO_CPP_SRC;
const IO_HEADER_C_FALLBACK = `#pragma once\n` + IO_C_SRC;

const WIN_BREAK_HELPER_C = `#include <windows.h>
#include <stdlib.h>
int main(int argc, char** argv) {
    if (argc < 2) return 1;
    DWORD pid = (DWORD)strtoul(argv[1], NULL, 10);
    if (!pid) return 1;
    HANDLE h = OpenProcess(PROCESS_ALL_ACCESS, FALSE, pid);
    if (!h) return 2;
    BOOL ok = DebugBreakProcess(h);
    CloseHandle(h);
    return ok ? 0 : 3;
}
`;

/** C 源文件改用 gcc/clang，保留相对目录前缀，并去掉 C++ 专用的 -std 参数 */
export function adaptForC(sourceFile: string, compiler: string, flags: string[]): { compiler: string; flags: string[] } {
  if (!/\.c$/i.test(sourceFile)) return { compiler, flags };
  const dir = path.dirname(compiler);
  const base = path.basename(compiler);
  let swapped = base;
  if (/clang\+\+/i.test(base)) swapped = base.replace(/clang\+\+/i, 'clang');
  else if (/g\+\+/i.test(base)) swapped = base.replace(/g\+\+/i, 'gcc');
  const hasDir = /[\\/]/.test(compiler);
  const outCompiler = hasDir ? path.join(dir, swapped) : swapped;
  const f = flags.map(x => (/^-std=(c|gnu)\+\+/i.test(x) ? '-std=gnu11' : x));
  return { compiler: outCompiler, flags: f };
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

function isDirWritable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 选一个只含 ASCII 且可写的构建目录：Windows 版 GDB / freopen 对非 ASCII 路径支持不可靠。 */
export function defaultBuildRoot(setting?: string): string {
  if (setting && setting.trim()) {
    const custom = setting.trim();
    if (process.platform !== 'win32' || isAscii(custom)) return custom;
    // Windows 下用户手填了含中文的构建目录时回退到 ASCII 目录，防止 freopen / GDB source 静默失败
  }
  const tmp = os.tmpdir();
  if (isAscii(tmp)) return path.join(tmp, 'cpviz');
  if (process.platform === 'win32') {
    const primary = path.join(process.env.SystemDrive || 'C:', '\\cpviz-tmp');
    if (isDirWritable(primary)) return primary;
    const pub = process.env.PUBLIC ? path.join(process.env.PUBLIC, 'cpviz-tmp') : 'C:\\Users\\Public\\cpviz-tmp';
    if (isAscii(pub) && isDirWritable(pub)) return pub;
    return primary;
  }
  return path.join('/tmp', 'cpviz');
}

export function buildDirFor(root: string, sourceFile: string): string {
  const h = crypto.createHash('sha1').update(path.resolve(sourceFile).toLowerCase()).digest('hex').slice(0, 10);
  return path.join(root, h);
}

export function exeNameFor(sourceFile: string): string {
  const base = path.basename(sourceFile).replace(/\.[^.]+$/, '');
  const safe = isAscii(base) && /^[\w.-]+$/.test(base) ? base : 'prog_' + crypto.createHash('sha1').update(base).digest('hex').slice(0, 6);
  return safe + (process.platform === 'win32' ? '.exe' : '');
}

/** 解析 GCC / Clang 编译与链接错误（含无列号错误与 ld 未定义引用错误） */
export function parseDiagnostics(text: string): Diag[] {
  const out: Diag[] = [];
  const fullRe = /^(.*?):(\d+):(\d+):\s+(fatal error|error|warning|note):\s+(.*)$/;
  const noColRe = /^(.*?):(\d+):\s+(fatal error|error|warning|note):\s+(.*)$/;
  const ldRefRe = /^(.*?):(\d+):\s+(undefined reference to .*|multiple definition of .*)$/;
  for (const raw of text.split(/\r?\n/)) {
    let m = fullRe.exec(raw);
    if (m) {
      const sev = m[4] === 'fatal error' ? 'error' : (m[4] as Diag['severity']);
      out.push({ file: m[1], line: Math.max(1, +m[2]), col: Math.max(1, +m[3]), severity: sev, message: m[5] });
      continue;
    }
    m = noColRe.exec(raw);
    if (m) {
      const sev = m[3] === 'fatal error' ? 'error' : (m[3] as Diag['severity']);
      out.push({ file: m[1], line: Math.max(1, +m[2]), col: 1, severity: sev, message: m[4] });
      continue;
    }
    m = ldRefRe.exec(raw);
    if (m) {
      out.push({ file: m[1], line: Math.max(1, +m[2]), col: 1, severity: 'error', message: m[3] });
    }
  }
  return out;
}

export function ioHeaderPath(buildDir: string): string { return path.join(buildDir, 'cpviz_io.h'); }

function fileSha1(file: string): string | undefined {
  try { return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); } catch { return undefined; }
}

function fileMtime(file: string): number {
  try { return fs.statSync(file).mtimeMs; } catch { return -1; }
}

/** 解析 GCC -MMD -MF 生成的 Makefile 依赖文件 */
export function parseDepFile(depPath: string, baseDir?: string): string[] {
  let raw: string;
  try { raw = fs.readFileSync(depPath, 'utf8'); } catch { return []; }
  // 合并续行符 `\<CR>?<LF>`
  const joined = raw.replace(/\\\r?\n/g, ' ');
  // 目标名与冒号之间可能含 Windows 盘符 `C:\...`：匹配第一个 `:` 后跟空白（或行尾）
  const m = /:\s+/.exec(joined);
  if (!m) return [];
  const rest = joined.slice(m.index + m[0].length).trim();
  const deps: string[] = [];
  let cur = '';
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '\\' && i + 1 < rest.length && (rest[i + 1] === ' ' || rest[i + 1] === '#')) {
      cur += rest[i + 1]; i++; continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { deps.push(cur); cur = ''; }
    } else cur += ch;
  }
  if (cur) deps.push(cur);
  return [...new Set(deps.map(d => (baseDir ? path.resolve(baseDir, d) : path.resolve(d))))];
}

function spawnCollect(cmd: string, args: string[], cwd: string, timeoutMs = 60000, stdinText?: string): Promise<{ code: number | null; stdout: string; stderr: string; error?: Error }> {
  return new Promise(resolve => {
    let stdout = '', stderr = '', done = false;
    const finish = (r: { code: number | null; stdout: string; stderr: string; error?: Error }) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    let p;
    try {
      p = spawn(cmd, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      });
    } catch (e: any) {
      finish({ code: null, stdout: '', stderr: '', error: e });
      return;
    }
    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { p.kill(); } catch { /* ignore */ }
      finish({ code: null, stdout, stderr, error: new Error(`命令超时（${Math.round(timeoutMs / 1000)}s）`) });
    }, timeoutMs) : undefined;
    p.stdout.on('data', d => (stdout += d.toString('utf8')));
    p.stderr.on('data', d => (stderr += d.toString('utf8')));
    p.on('error', e => finish({ code: null, stdout, stderr, error: e }));
    p.on('close', code => finish({ code, stdout, stderr }));
    if (stdinText !== undefined) {
      p.stdin.on('error', () => { /* ignore */ });
      try { p.stdin.end(stdinText); } catch { /* ignore */ }
    } else {
      try { p.stdin.end(); } catch { /* ignore */ }
    }
  });
}

const inFlightIoObj = new Map<string, Promise<string | null>>();

/** 预编译并缓存 cpviz_io.o，以链接方式注入调试 I/O，彻底避免 -include 污染用户源码和破坏 PCH */
async function ensureIoObject(buildRoot: string, compiler: string, flags: string[], isC: boolean): Promise<string | null> {
  const archFlags = flags.filter(f => /^-m(32|64|arch=|tune=)/.test(f));
  const key = crypto.createHash('sha1').update(JSON.stringify({
    v: 1, compiler, mtime: fileMtime(compiler), isC, archFlags,
  })).digest('hex').slice(0, 12);
  const ioDir = path.join(buildRoot, 'io');
  const objPath = path.join(ioDir, `cpviz_io_${isC ? 'c' : 'cpp'}_${key}.o`);
  if (fs.existsSync(objPath) && fs.statSync(objPath).size > 0) return objPath;
  const inflight = inFlightIoObj.get(objPath);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      fs.mkdirSync(ioDir, { recursive: true });
      const srcPath = path.join(ioDir, `cpviz_io_${isC ? 'c' : 'cpp'}_${key}.${isC ? 'c' : 'cpp'}`);
      const src = isC ? IO_C_SRC : IO_CPP_SRC;
      if (!fs.existsSync(srcPath) || fs.readFileSync(srcPath, 'utf8') !== src) fs.writeFileSync(srcPath, src, 'utf8');
      const tmpObj = objPath + `.${process.pid}.tmp.o`;
      const args = [...archFlags, ...(isC ? [] : ['-std=c++17']), '-O1', '-c', srcPath, '-o', tmpObj];
      const r = await spawnCollect(compiler, args, ioDir, 30000);
      if (r.error || r.code !== 0 || !fs.existsSync(tmpObj)) {
        try { fs.unlinkSync(tmpObj); } catch { /* ignore */ }
        return null;
      }
      try { fs.renameSync(tmpObj, objPath); } catch {
        if (!fs.existsSync(objPath)) { fs.copyFileSync(tmpObj, objPath); }
        try { fs.unlinkSync(tmpObj); } catch { /* ignore */ }
      }
      return objPath;
    } catch {
      return null;
    } finally {
      inFlightIoObj.delete(objPath);
    }
  })();
  inFlightIoObj.set(objPath, task);
  return task;
}

const bitsHeaderCache = new Map<string, string | null>();
const inFlightPch = new Map<string, Promise<string | null>>();

async function findBitsStdcppHeader(compiler: string): Promise<string | null> {
  const key = `${compiler}|${fileMtime(compiler)}`;
  if (bitsHeaderCache.has(key)) return bitsHeaderCache.get(key)!;
  const r = await spawnCollect(compiler, ['-E', '-H', '-x', 'c++', '-'], os.tmpdir(), 15000, '#include <bits/stdc++.h>\n');
  const m = /^\.\s+(.+bits[\\/]+stdc\+\+\.h)\s*$/m.exec(r.stderr || '');
  const found = m && fs.existsSync(m[1].trim()) ? m[1].trim() : null;
  bitsHeaderCache.set(key, found);
  return found;
}

function pchFlagsFrom(flags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    // 跳过带参数的路径/输出选项
    if (f === '-o' || f === '-I' || f === '-isystem' || f === '-include' || f === '-L' || f === '-MF' || f === '-MT' || f === '-MQ') {
      i++; continue;
    }
    if (/^(-std=|-g|-O[0-3sfastz]?$|-D|-U|-f|-m|-pthread$)/.test(f) && !f.startsWith('-Wl,')) {
      out.push(f);
    }
  }
  return out;
}

/** 自动为 <bits/stdc++.h> 生成并复用 GCC PCH（按编译器 + 标志哈希隔离），失败时静默回退 */
async function ensureBitsPch(buildRoot: string, compiler: string, flags: string[]): Promise<string | null> {
  if (/clang/i.test(path.basename(compiler))) return null;
  const pFlags = pchFlagsFrom(flags);
  const key = crypto.createHash('sha1').update(JSON.stringify({
    v: 1, compiler, mtime: fileMtime(compiler), pFlags,
  })).digest('hex').slice(0, 12);
  const pchRoot = path.join(buildRoot, 'pch', key);
  const gchPath = path.join(pchRoot, 'bits', 'stdc++.h.gch');
  if (fs.existsSync(gchPath) && fs.statSync(gchPath).size > 0) {
    try { const now = new Date(); fs.utimesSync(pchRoot, now, now); } catch { /* ignore */ }
    return pchRoot;
  }
  const inflight = inFlightPch.get(gchPath);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      const header = await findBitsStdcppHeader(compiler);
      if (!header) return null;
      const bitsDir = path.join(pchRoot, 'bits');
      fs.mkdirSync(bitsDir, { recursive: true });
      const tmpGch = gchPath + `.${process.pid}.tmp`;
      const args = [...pFlags, '-x', 'c++-header', header, '-o', tmpGch];
      const r = await spawnCollect(compiler, args, pchRoot, 45000);
      if (r.error || r.code !== 0 || !fs.existsSync(tmpGch)) {
        try { fs.unlinkSync(tmpGch); } catch { /* ignore */ }
        return null;
      }
      try { fs.renameSync(tmpGch, gchPath); } catch {
        if (!fs.existsSync(gchPath)) fs.copyFileSync(tmpGch, gchPath);
        try { fs.unlinkSync(tmpGch); } catch { /* ignore */ }
      }
      evictOldPchDirs(path.join(buildRoot, 'pch'), pchRoot, 4);
      return pchRoot;
    } catch {
      return null;
    } finally {
      inFlightPch.delete(gchPath);
    }
  })();
  inFlightPch.set(gchPath, task);
  return task;
}

function evictOldPchDirs(pchBase: string, keepDir: string, maxCount = 4) {
  try {
    const ents = fs.readdirSync(pchBase, { withFileTypes: true }).filter(e => e.isDirectory());
    if (ents.length <= maxCount) return;
    const withTime = ents.map(e => {
      const full = path.join(pchBase, e.name);
      return { full, mtime: fileMtime(full) };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const item of withTime.slice(maxCount)) {
      if (path.resolve(item.full) === path.resolve(keepDir)) continue;
      try { fs.rmSync(item.full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

const SPECIAL_DIRS = new Set(['pch', 'io', 'helpers']);

/** LRU 清理构建根目录中长时间未使用的旧题目目录，防止 .exe 与 trace.ndjson 无限堆积 */
export function evictOldBuildDirs(buildRoot: string, keepDir?: string, maxDirs = 40, maxAgeMs = 14 * 24 * 3600 * 1000): void {
  try {
    if (!fs.existsSync(buildRoot)) return;
    const now = Date.now();
    const keep = keepDir ? path.resolve(keepDir).toLowerCase() : '';
    const entries = fs.readdirSync(buildRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && !SPECIAL_DIRS.has(e.name) && /^[0-9a-f]{10}$/i.test(e.name))
      .map(e => {
        const full = path.join(buildRoot, e.name);
        return { full, mtime: fileMtime(full) };
      })
      .sort((a, b) => b.mtime - a.mtime);
    entries.forEach((entry, idx) => {
      if (path.resolve(entry.full).toLowerCase() === keep) return;
      if (idx >= maxDirs || (entry.mtime > 0 && now - entry.mtime > maxAgeMs)) {
        try { fs.rmSync(entry.full, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });
  } catch { /* ignore */ }
}

const inFlightBreakHelper = new Map<string, Promise<string | null>>();

/** Windows 上按需预编译一次极小的 DebugBreakProcess 工具，替代每次暂停启动 PowerShell Add-Type/csc.exe */
export async function ensureBreakHelper(buildRoot: string, compilerPath: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const helperDir = path.join(buildRoot, 'helpers');
  const helperExe = path.join(helperDir, 'cpviz_break.exe');
  if (fs.existsSync(helperExe) && fs.statSync(helperExe).size > 0) return helperExe;
  const inflight = inFlightBreakHelper.get(helperExe);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      fs.mkdirSync(helperDir, { recursive: true });
      const srcPath = path.join(helperDir, 'cpviz_break.c');
      fs.writeFileSync(srcPath, WIN_BREAK_HELPER_C, 'utf8');
      const cComp = adaptForC(srcPath, compilerPath, []).compiler;
      const tmpExe = helperExe + `.${process.pid}.tmp.exe`;
      const r = await spawnCollect(cComp, ['-O2', '-s', srcPath, '-o', tmpExe], helperDir, 20000);
      if (r.error || r.code !== 0 || !fs.existsSync(tmpExe)) {
        try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
        return null;
      }
      try { fs.renameSync(tmpExe, helperExe); } catch {
        if (!fs.existsSync(helperExe)) fs.copyFileSync(tmpExe, helperExe);
        try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
      }
      return helperExe;
    } catch {
      return null;
    } finally {
      inFlightBreakHelper.delete(helperExe);
    }
  })();
  inFlightBreakHelper.set(helperExe, task);
  return task;
}

interface BuildMeta {
  version: number;
  compiler: string;
  compilerMtime: number;
  flags: string[];
  boundsCheck: boolean;
  ioHeader: boolean;
  ioObj: string | null;
  pchDir: string | null;
  sourceFile: string;
  deps: { file: string; sha1: string }[];
}

function cacheMatches(metaPath: string, exe: string, expected: Omit<BuildMeta, 'deps'>): boolean {
  if (!fs.existsSync(exe) || !fs.existsSync(metaPath)) return false;
  let meta: BuildMeta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { return false; }
  if (meta.version !== expected.version) return false;
  if (meta.compiler !== expected.compiler || meta.compilerMtime !== expected.compilerMtime) return false;
  if (meta.boundsCheck !== expected.boundsCheck || meta.ioHeader !== expected.ioHeader) return false;
  if (meta.ioObj !== expected.ioObj || meta.pchDir !== expected.pchDir) return false;
  if (meta.sourceFile !== expected.sourceFile) return false;
  if (JSON.stringify(meta.flags) !== JSON.stringify(expected.flags)) return false;
  if (!Array.isArray(meta.deps) || !meta.deps.length) return false;
  for (const dep of meta.deps) {
    const current = fileSha1(dep.file);
    if (!current || current !== dep.sha1) return false;
  }
  return true;
}

export async function compile(o: BuildOptions): Promise<BuildResult> {
  o = { ...o, sourceFile: path.resolve(o.sourceFile) };
  fs.mkdirSync(o.buildDir, { recursive: true });
  try { const now = new Date(); fs.utimesSync(o.buildDir, now, now); } catch { /* ignore */ }
  const buildRoot = o.buildRoot ? defaultBuildRoot(o.buildRoot) : path.dirname(o.buildDir);
  const exeBase = o.outputName || exeNameFor(o.sourceFile);
  const exe = path.join(o.buildDir, exeBase);
  const stem = exeBase.replace(/\.exe$/i, '');
  const depFile = path.join(o.buildDir, stem + '.d');
  const metaFile = path.join(o.buildDir, stem + '.meta.json');

  const isC = /\.c$/i.test(o.sourceFile);
  const ad = adaptForC(o.sourceFile, o.compiler, o.flags);
  const compiler = ad.compiler;
  const baseFlags = [...ad.flags];
  if (o.boundsCheck) baseFlags.push('-D_GLIBCXX_ASSERTIONS');
  const wantIo = o.ioHeader !== false;

  // 1. 准备链接式 cpviz_io.o（调试模式）
  let ioObj: string | null = null;
  let ioFallbackInclude: string | null = null;
  if (wantIo) {
    ioObj = await ensureIoObject(buildRoot, compiler, baseFlags, isC);
    if (!ioObj) {
      const h = isC ? path.join(o.buildDir, 'cpviz_io_c.h') : ioHeaderPath(o.buildDir);
      const text = isC ? IO_HEADER_C_FALLBACK : IO_HEADER_FALLBACK;
      if (!fs.existsSync(h) || fs.readFileSync(h, 'utf8') !== text) fs.writeFileSync(h, text);
      ioFallbackInclude = h;
    }
  }

  // 2. 检测是否使用 <bits/stdc++.h> 并准备 PCH
  let pchDir: string | null = null;
  if (!isC && o.usePch !== false && !ioFallbackInclude) {
    let srcText = '';
    try { srcText = fs.readFileSync(o.sourceFile, 'utf8'); } catch { /* ignore */ }
    if (/^\s*#\s*include\s*<\s*bits\/stdc\+\+\.h\s*>/m.test(srcText)) {
      pchDir = await ensureBitsPch(buildRoot, compiler, baseFlags);
    }
  }

  const compilerMtime = fileMtime(compiler);
  const metaHeader: Omit<BuildMeta, 'deps'> = {
    version: 2,
    compiler,
    compilerMtime,
    flags: baseFlags,
    boundsCheck: !!o.boundsCheck,
    ioHeader: wantIo,
    ioObj,
    pchDir,
    sourceFile: o.sourceFile,
  };

  const makeArgs = (usePchDir: string | null) => {
    const a: string[] = [];
    if (usePchDir) a.push('-I', usePchDir);
    a.push(...baseFlags);
    if (ioFallbackInclude) a.push('-include', ioFallbackInclude);
    a.push('-MMD', '-MF', depFile, o.sourceFile);
    if (ioObj) a.push(ioObj);
    a.push('-o', exe);
    return a;
  };

  const args = makeArgs(pchDir);
  const command = [compiler, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');

  // 3. 安全增量缓存命中检查（校验源码及 -MMD 记录的全部用户头文件 SHA-1）
  if (!o.force && cacheMatches(metaFile, exe, metaHeader)) {
    return { ok: true, exe, output: '', diagnostics: [], skipped: true, usedPch: !!pchDir, command, ms: 0 };
  }

  // Windows 上上一次调试的进程可能还没完全退出，exe 被占用时稍等再试
  for (let i = 0; i < 8 && fs.existsSync(exe); i++) {
    try { fs.unlinkSync(exe); break; } catch { await new Promise(r => setTimeout(r, 150)); }
  }

  const t0 = Date.now();
  let res = await spawnCollect(compiler, args, path.dirname(o.sourceFile), 120000);
  let usedPch = !!pchDir;
  let finalCommand = command;

  // 若 PCH 意外不兼容导致编译失败，自动去掉 PCH 重试一次
  if (pchDir && !res.error && res.code !== 0 && /precompiled|pch|stdc\+\+\.h\.gch/i.test(res.stderr + res.stdout)) {
    const fallbackArgs = makeArgs(null);
    finalCommand = [compiler, ...fallbackArgs].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    res = await spawnCollect(compiler, fallbackArgs, path.dirname(o.sourceFile), 120000);
    usedPch = false;
    metaHeader.pchDir = null;
  }

  const ms = Date.now() - t0;
  if (res.error) {
    return {
      ok: false, exe,
      output: `无法启动编译器 ${compiler}：${res.error.message}\n请在设置 cpviz.compiler.path 中指定 g++ 的完整路径。`,
      diagnostics: [], skipped: false, usedPch: false, command: finalCommand, ms,
    };
  }

  const output = res.stdout + res.stderr;
  const ok = res.code === 0;
  if (ok) {
    // 写入依赖与校验元数据
    try {
      const depList = parseDepFile(depFile, path.dirname(o.sourceFile)).filter(d => !/\.gch$/i.test(d));
      const samePath = (a: string, b: string) =>
        process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
      if (!depList.some(d => samePath(d, o.sourceFile))) depList.unshift(o.sourceFile);
      const deps: { file: string; sha1: string }[] = [];
      for (const f of depList) {
        const h = fileSha1(f);
        if (h) deps.push({ file: f, sha1: h });
      }
      const meta: BuildMeta = { ...metaHeader, deps };
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), 'utf8');
    } catch { /* ignore cache write error */ }
    evictOldBuildDirs(buildRoot, o.buildDir);
  } else {
    try { fs.unlinkSync(metaFile); } catch { /* ignore */ }
  }

  return { ok, exe, output, diagnostics: parseDiagnostics(output), skipped: false, usedPch, command: finalCommand, ms };
}

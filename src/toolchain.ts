// 查找 g++、gdb、libstdc++ 打印器目录，检查 GDB 是否带 Python。不依赖 vscode。
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const isWin = process.platform === 'win32';

/** Windows 下大小写不敏感的路径规范键 */
export function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return isWin ? resolved.toLowerCase() : resolved;
}

export function findOnPath(name: string): string | undefined {
  const exts = isWin ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name.toLowerCase().endsWith(ext) ? name : name + ext);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  return undefined;
}

const COMMON_WIN_DIRS = [
  'C:\\msys64\\ucrt64\\bin', 'C:\\msys64\\mingw64\\bin', 'C:\\msys64\\clang64\\bin',
  'C:\\mingw64\\bin', 'C:\\MinGW\\bin', 'C:\\TDM-GCC-64\\bin',
  'C:\\Program Files\\mingw-w64\\mingw64\\bin',
];

export function resolveCompiler(setting: string): string {
  const s = (setting || 'g++').trim();
  if (path.isAbsolute(s)) return s;
  const hit = findOnPath(s);
  if (hit) return hit;
  if (isWin) {
    for (const d of COMMON_WIN_DIRS) {
      const p = path.join(d, 'g++.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return s;
}

export function resolveGdb(setting: string, compilerPath: string): string {
  const s = (setting || '').trim();
  if (s && path.isAbsolute(s)) return s;
  if (s && s !== 'gdb') return findOnPath(s) ?? s;
  if (path.isAbsolute(compilerPath)) {
    const sib = path.join(path.dirname(compilerPath), isWin ? 'gdb.exe' : 'gdb');
    if (fs.existsSync(sib)) return sib;
  }
  const hit = findOnPath('gdb');
  if (hit) return hit;
  if (isWin) {
    for (const d of COMMON_WIN_DIRS) {
      const p = path.join(d, 'gdb.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return 'gdb';
}

/** libstdc++ 的 Python 打印器目录（MinGW: <prefix>/share/gcc-<ver>/python） */
export function printerDirs(compilerPath: string): string[] {
  const out: string[] = [];
  const tryDir = (d: string) => {
    try { if (fs.existsSync(path.join(d, 'libstdcxx'))) out.push(d); } catch { /* ignore */ }
  };
  const roots: string[] = [];
  if (path.isAbsolute(compilerPath)) roots.push(path.join(path.dirname(compilerPath), '..', 'share'));
  if (!isWin) roots.push('/usr/share', '/usr/local/share');
  for (const r of roots) {
    let names: string[] = [];
    try { names = fs.readdirSync(r); } catch { continue; }
    for (const n of names.sort().reverse()) if (/^gcc(-[\d.]+)?$/.test(n)) tryDir(path.join(r, n, 'python'));
  }
  return [...new Set(out.map(p => path.resolve(p)))];
}

export interface GdbCheck { ok: boolean; python: boolean; version?: string; message?: string; }

// 只缓存已确认 ok && python 的结果，且绑定二进制 mtime，绝不把 python:false 永久锁死在内存里
const cache = new Map<string, { mtimeMs: number; result: GdbCheck }>();

function fileMtime(p: string): number {
  try { return fs.statSync(p).mtimeMs; } catch { return -1; }
}

export function checkGdb(gdbPath: string, force = false): Promise<GdbCheck> {
  const mtime = fileMtime(gdbPath);
  if (!force) {
    const hit = cache.get(gdbPath);
    if (hit && hit.mtimeMs === mtime) return Promise.resolve(hit.result);
  }
  return new Promise(resolve => {
    execFile(gdbPath, ['-nx', '-q', '-batch', '-ex', 'python print("cpviz-py-ok")', '-ex', 'show version'],
      { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
        const text = String(stdout) + String(stderr);
        if (err && !text) {
          resolve({ ok: false, python: false, message: `无法运行 GDB（${gdbPath}）：${err.message}` });
          return;
        }
        const m = /GNU gdb[^\n]*?(\d+\.\d+[\w.-]*)/.exec(text);
        const r: GdbCheck = { ok: true, python: text.includes('cpviz-py-ok'), version: m?.[1] };
        if (!r.python) {
          r.message = '这个 GDB 没有编译 Python 支持，可视化、查询和轨迹录制不可用。推荐安装 MSYS2 的 UCRT64 工具链（pacman -S mingw-w64-ucrt-x86_64-gdb）。';
          cache.delete(gdbPath);
        } else {
          cache.set(gdbPath, { mtimeMs: mtime, result: r });
        }
        resolve(r);
      });
  });
}

// 编译当前文件。不依赖 vscode。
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
  boundsCheck?: boolean;
  ioHeader?: boolean;
  force?: boolean;
}

export interface BuildResult {
  ok: boolean;
  exe: string;
  output: string;
  diagnostics: Diag[];
  skipped: boolean;
  command: string;
  ms: number;
}

const IO_HEADER = `// 由 CP Visual Debugger 生成：调试时把输入输出接到文件，源码不需要任何改动。
#pragma once
#include <cstdio>
#include <cstdlib>
#include <iostream>
namespace cpviz_io_detail {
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

const IO_HEADER_C = `/* 由 CP Visual Debugger 生成：调试时把输入输出接到文件 */
#pragma once
#include <stdio.h>
#include <stdlib.h>
__attribute__((constructor)) static void cpviz_io_init(void) {
    const char* p = getenv("CPVIZ_STDIN");
    if (p && *p) freopen(p, "r", stdin);
    p = getenv("CPVIZ_STDOUT");
    if (p && *p) { freopen(p, "w", stdout); if (getenv("CPVIZ_UNBUFFERED")) setvbuf(stdout, NULL, _IONBF, 0); }
}
`;

/** C 源文件改用 gcc，并去掉 C++ 专用的 -std 参数 */
export function adaptForC(sourceFile: string, compiler: string, flags: string[]): { compiler: string; flags: string[] } {
  if (!/\.c$/i.test(sourceFile)) return { compiler, flags };
  const base = path.basename(compiler);
  const c = /g\+\+/.test(base) ? path.join(path.dirname(compiler), base.replace('g++', 'gcc')).replace(/^\.[\\/]/, '') : compiler;
  const f = flags.map(x => (/^-std=(c|gnu)\+\+/.test(x) ? '-std=gnu11' : x));
  return { compiler: path.isAbsolute(compiler) ? c : base.replace('g++', 'gcc'), flags: f };
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** 选一个只含 ASCII 的构建目录：Windows 版 GDB 对中文、空格路径的支持不可靠。 */
export function defaultBuildRoot(setting?: string): string {
  if (setting && setting.trim()) return setting.trim();
  const tmp = os.tmpdir();
  if (isAscii(tmp)) return path.join(tmp, 'cpviz');
  if (process.platform === 'win32') return path.join(process.env.SystemDrive || 'C:', '\\cpviz-tmp');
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

export function parseDiagnostics(text: string): Diag[] {
  const out: Diag[] = [];
  const re = /^(.*?):(\d+):(\d+):\s+(fatal error|error|warning|note):\s+(.*)$/;
  for (const raw of text.split(/\r?\n/)) {
    const m = re.exec(raw);
    if (!m) continue;
    const sev = m[4] === 'fatal error' ? 'error' : (m[4] as Diag['severity']);
    out.push({ file: m[1], line: +m[2], col: +m[3], severity: sev, message: m[5] });
  }
  return out;
}

export function ioHeaderPath(buildDir: string): string { return path.join(buildDir, 'cpviz_io.h'); }

export async function compile(o: BuildOptions): Promise<BuildResult> {
  o = { ...o, sourceFile: path.resolve(o.sourceFile) };
  fs.mkdirSync(o.buildDir, { recursive: true });
  const exe = path.join(o.buildDir, exeNameFor(o.sourceFile));
  const isC = /\.c$/i.test(o.sourceFile);
  const ad = adaptForC(o.sourceFile, o.compiler, o.flags);
  o = { ...o, compiler: ad.compiler };
  const flags = [...ad.flags];
  if (o.boundsCheck) flags.push('-D_GLIBCXX_ASSERTIONS');
  if (o.ioHeader !== false) {
    const h = isC ? path.join(o.buildDir, 'cpviz_io_c.h') : ioHeaderPath(o.buildDir);
    const text = isC ? IO_HEADER_C : IO_HEADER;
    if (!fs.existsSync(h) || fs.readFileSync(h, 'utf8') !== text) fs.writeFileSync(h, text);
    flags.push('-include', h);
  }
  const args = [...flags, o.sourceFile, '-o', exe];
  const command = [o.compiler, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  // 每次都重新编译：只检查主文件会漏掉头文件、强制包含文件等依赖的修改。
  // Windows 上上一次调试的进程可能还没完全退出，exe 被占用时稍等再试
  for (let i = 0; i < 8 && fs.existsSync(exe); i++) {
    try { fs.unlinkSync(exe); break; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  const t0 = Date.now();
  return new Promise(resolve => {
    let output = '';
    let p;
    try {
      p = spawn(o.compiler, args, { cwd: path.dirname(o.sourceFile), windowsHide: true });
    } catch (e: any) {
      resolve({ ok: false, exe, output: String(e?.message ?? e), diagnostics: [], skipped: false, command, ms: 0 });
      return;
    }
    p.stdout.on('data', d => (output += d.toString('utf8')));
    p.stderr.on('data', d => (output += d.toString('utf8')));
    p.on('error', e => {
      resolve({ ok: false, exe, output: `无法启动编译器 ${o.compiler}：${e.message}\n请在设置 cpviz.compiler.path 中指定 g++ 的完整路径。`, diagnostics: [], skipped: false, command, ms: Date.now() - t0 });
    });
    p.on('close', code => {
      const ok = code === 0;
      resolve({ ok, exe, output, diagnostics: parseDiagnostics(output), skipped: false, command, ms: Date.now() - t0 });
    });
  });
}

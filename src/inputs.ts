// 样例输入的发现与选择
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { normalizePathKey } from './toolchain';

export type CphChoice = { kind: 'cph'; file: string; index: number; testId?: string | number };
export type InputChoice = { kind: 'file'; file: string } | CphChoice | { kind: 'clipboard' } | { kind: 'none' };
export interface CphTest { index: number; id?: string | number; input: string; output?: string; }
export interface CphProblem { file: string; tests: CphTest[]; }
export interface InputData { stdinFile: string | null; stdinText?: string; expectedOutput?: string; inputLabel?: string; }

const KEY = (src: string) => 'cpviz.input:' + path.resolve(src).toLowerCase();

// 按 (filePath, mtimeMs, size) 缓存已解析的 .prob 文件，避免每次切换标签页重复同步读盘与 JSON.parse
const probCache = new Map<string, { mtimeMs: number; size: number; srcPath: string; tests: CphTest[] } | null>();

function readProbCached(file: string): { srcPath: string; tests: CphTest[] } | undefined {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { probCache.delete(file); return undefined; }
  const hit = probCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return { srcPath: hit.srcPath, tests: hit.tests };
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof data.srcPath !== 'string' || !Array.isArray(data.tests)) {
      probCache.delete(file);
      return undefined;
    }
    const tests: CphTest[] = [];
    data.tests.forEach((t: any, index: number) => {
      if (t && typeof t.input === 'string') {
        tests.push({
          index,
          id: typeof t.id === 'number' || typeof t.id === 'string' ? t.id : undefined,
          input: t.input,
          output: typeof t.output === 'string' ? t.output : undefined,
        });
      }
    });
    probCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, srcPath: data.srcPath, tests });
    return { srcPath: data.srcPath, tests };
  } catch {
    probCache.delete(file);
    return undefined;
  }
}

function loadCph(file: string, sourceFile: string): CphProblem | undefined {
  const parsed = readProbCached(file);
  if (!parsed || normalizePathKey(parsed.srcPath) !== normalizePathKey(sourceFile)) return undefined;
  return { file, tests: parsed.tests };
}

function resolveSaveLocation(sourceFile: string): string {
  const customRaw = (vscode.workspace.getConfiguration('cph').get<string>('general.saveLocation', '') || '').trim();
  if (customRaw) {
    let resolved = customRaw;
    if (resolved === '~' || resolved.startsWith('~/') || resolved.startsWith('~\\')) {
      resolved = path.join(os.homedir(), resolved.slice(2));
    } else if (!path.isAbsolute(resolved)) {
      const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(sourceFile);
      resolved = path.resolve(wsRoot, resolved);
    }
    if (fs.existsSync(resolved)) return resolved;
  }
  return path.join(path.dirname(sourceFile), '.cph');
}

function flipWinDriveCase(p: string): string | undefined {
  if (process.platform !== 'win32' || !/^[A-Za-z]:/.test(p)) return undefined;
  const first = p[0];
  const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return flipped + p.slice(1);
}

/** Read CPH's own problem file; never match a migrated file by basename alone. */
export function findCph(sourceFile: string): CphProblem | undefined {
  const dir = resolveSaveLocation(sourceFile);
  const base = path.basename(sourceFile);
  const exact = path.join(dir, `.${base}_${createHash('md5').update(sourceFile).digest('hex')}.prob`);
  const direct = loadCph(exact, sourceFile);
  if (direct) return direct.tests.length ? direct : undefined;
  // Windows 盘符大小写差异：先尝试翻转盘符的 MD5，命中时无需扫描整个 .cph 目录
  const altSource = flipWinDriveCase(sourceFile);
  if (altSource) {
    const altFile = path.join(dir, `.${base}_${createHash('md5').update(altSource).digest('hex')}.prob`);
    const alt = loadCph(altFile, sourceFile);
    if (alt) return alt.tests.length ? alt : undefined;
  }
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return undefined; }
  const prefix = `.${base}_`.toLowerCase();
  for (const name of names) {
    if (!name.toLowerCase().startsWith(prefix) || !name.endsWith('.prob')) continue;
    const problem = loadCph(path.join(dir, name), sourceFile);
    if (problem?.tests.length) return problem;
  }
  return undefined;
}

export function cphChoice(file: string, test: CphTest): CphChoice {
  return { kind: 'cph', file, index: test.index, testId: test.id };
}

function selectedCph(sourceFile: string, choice: CphChoice): (CphTest & { file: string }) | undefined {
  const p = findCph(sourceFile);
  const test = choice.testId === undefined ? p?.tests.find(t => t.index === choice.index) : p?.tests.find(t => t.id === choice.testId);
  return test && p ? { ...test, file: p.file } : undefined;
}

export function findCandidates(sourceFile: string): string[] {
  const dir = path.dirname(sourceFile);
  const base = path.basename(sourceFile).replace(/\.[^.]+$/, '');
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const score = (n: string): number => {
    const l = n.toLowerCase(), b = base.toLowerCase();
    if (l === b + '.in') return 0;
    if (l === b + '.txt' && l !== path.basename(sourceFile).toLowerCase()) return 1;
    if (l.startsWith(b) && l.endsWith('.in')) return 2;
    if (l === 'in.txt' || l === 'input.txt' || l === 'in' || l === 'input') return 3;
    if (l.endsWith('.in')) return 4;
    return -1;
  };
  return names.map(n => [n, score(n)] as const).filter(([, s]) => s >= 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0], undefined, { numeric: true }))
    .map(([n]) => path.join(dir, n));
}

export function describe(c: InputChoice | undefined): string {
  if (!c) return '自动识别';
  if (c.kind === 'file') return path.basename(c.file);
  if (c.kind === 'cph') return `CPH 样例 ${c.index + 1}`;
  if (c.kind === 'clipboard') return '剪贴板';
  return '无输入';
}

export class InputManager {
  constructor(private state: vscode.Memento) {}

  remembered(sourceFile: string): InputChoice | undefined {
    const c = this.state.get<InputChoice>(KEY(sourceFile));
    if (c?.kind === 'file' && !fs.existsSync(c.file)) return undefined;
    if (c?.kind === 'cph') {
      const test = selectedCph(sourceFile, c);
      return test ? cphChoice(test.file, test) : undefined;
    }
    return c;
  }

  current(sourceFile: string): InputChoice | undefined {
    const remembered = this.remembered(sourceFile);
    if (remembered) return remembered;
    const p = findCph(sourceFile);
    return p ? cphChoice(p.file, p.tests[0]) : undefined;
  }

  async read(sourceFile: string, choice: InputChoice): Promise<InputData | undefined> {
    if (choice.kind === 'file') {
      const targetKey = normalizePathKey(choice.file);
      const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && normalizePathKey(d.uri.fsPath) === targetKey);
      if (doc?.isDirty && !await doc.save()) return undefined;
      return { stdinFile: choice.file };
    }
    if (choice.kind === 'cph') {
      // 不再固定睡眠 650ms；若 .prob 文档在编辑器中打开且未保存则先保存，然后立即读取最新内容
      const targetKey = normalizePathKey(choice.file);
      const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && normalizePathKey(d.uri.fsPath) === targetKey);
      if (doc?.isDirty && !await doc.save()) return undefined;
      const test = selectedCph(sourceFile, choice);
      if (!test) {
        void vscode.window.showWarningMessage('所选 CPH 样例已删除或无法读取，请点击“输入”重新选择。');
        return undefined;
      }
      return { stdinFile: null, stdinText: test.input, expectedOutput: test.output, inputLabel: describe(cphChoice(test.file, test)) };
    }
    return { stdinFile: null, stdinText: choice.kind === 'clipboard' ? await vscode.env.clipboard.readText() : '' };
  }

  async remember(sourceFile: string, c: InputChoice) { await this.state.update(KEY(sourceFile), c); }

  /** 决定本次调试用哪个输入；必要时弹出选择框。返回 undefined 表示用户取消。 */
  async resolve(sourceFile: string, forcePick = false): Promise<InputChoice | undefined> {
    if (!forcePick) {
      const r = this.remembered(sourceFile);
      if (r) return r;
      const cph = findCph(sourceFile);
      if (cph) {
        const c = cphChoice(cph.file, cph.tests[0]);
        await this.remember(sourceFile, c);
        return c;
      }
      const cands = findCandidates(sourceFile);
      if (cands.length === 1) { const c: InputChoice = { kind: 'file', file: cands[0] }; await this.remember(sourceFile, c); return c; }
    }
    return this.pick(sourceFile);
  }

  async pick(sourceFile: string): Promise<InputChoice | undefined> {
    const cands = findCandidates(sourceFile);
    const base = path.basename(sourceFile).replace(/\.[^.]+$/, '');
    type Item = vscode.QuickPickItem & { choice?: InputChoice; create?: boolean };
    const cph = findCph(sourceFile);
    const items: Item[] = cph ? cph.tests.map(t => ({ label: `$(beaker) CPH 样例 ${t.index + 1}`,
      description: t.input ? t.input.replace(/\s+/g, ' ').slice(0, 80) : '（空输入）', choice: cphChoice(cph.file, t) })) : [];
    items.push(...cands.map(f => ({ label: '$(file) ' + path.basename(f), description: path.dirname(f) === path.dirname(sourceFile) ? '' : path.dirname(f), choice: { kind: 'file', file: f } as InputChoice })));
    items.push(
      { label: `$(new-file) ${fs.existsSync(path.join(path.dirname(sourceFile), base + '.in')) ? '打开' : '新建'} ${base}.in 并编辑`, create: true },
      { label: '$(clippy) 使用剪贴板内容', description: '每次启动读取当时的剪贴板', choice: { kind: 'clipboard' } },
      { label: '$(circle-slash) 不需要输入', description: '标准输入为空，不会等待手动输入', choice: { kind: 'none' } },
    );
    const sel = await vscode.window.showQuickPick(items, { title: `选择 ${path.basename(sourceFile)} 的样例输入`, placeHolder: cph
      ? 'CPH 样例每次启动读取最新内容；CP-VIZ 单独记住所选样例'
      : '未找到当前文件的 CPH 样例；请选择文件、剪贴板或无输入' });
    if (!sel) return undefined;
    if (sel.create) {
      const file = path.join(path.dirname(sourceFile), base + '.in');
      if (!fs.existsSync(file)) fs.writeFileSync(file, '');
      const c: InputChoice = { kind: 'file', file };
      await this.remember(sourceFile, c);
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
      vscode.window.showInformationMessage(`已打开 ${base}.in。填好后点击面板「编译并调试」，即可保存并调试 ${path.basename(sourceFile)}。`);
      return undefined;
    }
    await this.remember(sourceFile, sel.choice!);
    return sel.choice;
  }
}

// 扫描源码里每一行的 名字[下标] 写法，用于“行内下标感知”录制和数组指针标注。不依赖 vscode。

export type SubEntry = [base: string, indices: string[]];
export type SubTable = Record<number, SubEntry[]>;

const NOT_BASE = new Set(['int', 'long', 'char', 'bool', 'double', 'float', 'short', 'unsigned', 'signed', 'auto',
  'new', 'delete', 'operator', 'return', 'sizeof', 'const', 'static', 'void', 'struct', 'class', 'template', 'typename']);

/** 去掉注释和字符串/字符字面量（保留长度，便于按位置处理） */
export function stripCode(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && d === '*') {
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2;
    } else if (c === '"' || c === '\'') {
      const q = c; out += ' '; i++;
      while (i < n && src[i] !== q && src[i] !== '\n') {
        if (src[i] === '\\') { out += ' '; i++; }
        out += ' '; i++;
      }
      out += ' '; i++;
    } else if (c === '#' && (i === 0 || src[i - 1] === '\n' || /^\s*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i)))) {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
    } else { out += c; i++; }
  }
  return out;
}

function readBracket(s: string, i: number): [string, number] | null {
  // s[i] === '['
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '[') depth++;
    else if (s[j] === ']') { depth--; if (depth === 0) return [s.slice(i + 1, j), j + 1]; }
  }
  return null;
}

export function scanSubscripts(src: string, maxPerLine = 8): SubTable {
  const clean = stripCode(src);
  const lines = clean.split('\n');
  const table: SubTable = {};
  const re = /((?:::)?[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\[/g;
  lines.forEach((line, idx) => {
    const seen = new Set<string>();
    const list: SubEntry[] = [];
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) && list.length < maxPerLine) {
      const base = m[1].replace(/\s+/g, '');
      const first = base.split('.')[0];
      const before = line.slice(0, m.index).trimEnd();
      if (NOT_BASE.has(first) || before.endsWith('->') || /\boperator\s*$/.test(before)) continue;
      if (before.endsWith('.')) continue; // a.b[i] 已经作为整体匹配
      let pos = m.index + m[0].length - 1;
      const idxs: string[] = [];
      while (pos < line.length && line[pos] === '[') {
        const r = readBracket(line, pos);
        if (!r) break;
        const inner = r[0].trim();
        if (!inner || /^\s*\]/.test(inner)) break;
        idxs.push(inner);
        pos = r[1];
        while (pos < line.length && line[pos] === ' ') pos++;
      }
      if (!idxs.length) continue;
      // 结构化绑定 auto [a, b] 不是下标
      if (/\bauto\s*&?\s*$/.test(before)) continue;
      const key = base + '|' + idxs.join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      list.push([base, idxs]);
      re.lastIndex = m.index + m[0].length;
    }
    if (list.length) table[idx + 1] = list;
  });
  return table;
}

/** 每个数组名在源码里用过哪些“简单变量”作下标，例如 dist -> [u, v, i] */
export function pointerVars(table: SubTable): Record<string, string[]> {
  const out: Record<string, Set<string>> = {};
  for (const entries of Object.values(table)) {
    for (const [base, idxs] of entries) {
      const first = idxs[0].trim();
      const m = /^([A-Za-z_]\w*)(\s*[+-]\s*1)?$/.exec(first);
      if (!m) continue;
      (out[base] ??= new Set()).add(m[1]);
    }
  }
  const res: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(out)) res[k] = [...v].slice(0, 6);
  return res;
}

// 扫描源码里每一行的 名字[下标] 写法，用于“行内下标感知”录制和数组指针标注。不依赖 vscode。

export type SubEntry = [base: string, indices: string[]];
export type SubTable = Record<number, SubEntry[]>;

const NOT_BASE = new Set(['int', 'long', 'char', 'bool', 'double', 'float', 'short', 'unsigned', 'signed', 'auto',
  'new', 'delete', 'operator', 'return', 'sizeof', 'const', 'static', 'void', 'struct', 'class', 'template', 'typename']);

const isHexDigit = (ch: string | undefined) => !!ch && /[\da-fA-F]/.test(ch);

/** 去掉注释、预处理指令和字符串/字符字面量（保留长度，支持 C++14 数字分隔符 1'000 与多行宏） */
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
      // C++14 数字分隔符（如 1'000'000、0xFF'FF）：前后均为十六进制数字时不是字符字面量
      if (c === '\'' && isHexDigit(src[i - 1]) && isHexDigit(src[i + 1])) {
        out += c; i++;
        continue;
      }
      const q = c; out += ' '; i++;
      while (i < n && src[i] !== q && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) { out += ' '; i++; }
        out += ' '; i++;
      }
      if (i < n && src[i] === q) { out += ' '; i++; }
    } else if (c === '#' && (i === 0 || src[i - 1] === '\n' || /^\s*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i)))) {
      while (i < n) {
        if (src[i] === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') {
          out += ' \r\n'; i += 3; continue;
        }
        if (src[i] === '\\' && src[i + 1] === '\n') {
          out += ' \n'; i += 2; continue;
        }
        if (src[i] === '\n') break;
        out += ' '; i++;
      }
    } else { out += c; i++; }
  }
  return out;
}

function readBracket(s: string, i: number): [string, number] | null {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '[') depth++;
    else if (s[j] === ']') { depth--; if (depth === 0) return [s.slice(i + 1, j), j + 1]; }
  }
  return null;
}

// 判断标识符之前是否为数组/容器数组声明前缀（如 int dp[N][M]; 或 vector<int> adj[N];）
const DECL_BUILTIN_RE = /(?:^|[;{}])\s*(?:static\s+|const\s+|constexpr\s+|extern\s+|inline\s+|thread_local\s+|mutable\s+|volatile\s+|unsigned\s+|signed\s+|long\s+|short\s+)*(?:int|long|char|bool|double|float|short|wchar_t|char8_t|char16_t|char32_t|size_t|ssize_t|ptrdiff_t|int8_t|int16_t|int32_t|int64_t|uint8_t|uint16_t|uint32_t|uint64_t|__int128|ll|ull|ld)\s+(?:[A-Za-z_]\w*(?:\s*\[[^\]]*\])*\s*,\s*)*$/;
const DECL_TEMPLATE_RE = /(?:^|[;{}])\s*(?:static\s+|const\s+|constexpr\s+|extern\s+|inline\s+|thread_local\s+)?(?:(?:std|__gnu_pbds)::\s*)?[A-Za-z_]\w*\s*<[^;{}]*>\s+(?:[A-Za-z_]\w*(?:\s*\[[^\]]*\])*\s*,\s*)*$/;
const DECL_TEMPLATE_TIGHT_RE = /(?:^|[;{}])\s*(?:static\s+|const\s+|constexpr\s+|extern\s+|inline\s+|thread_local\s+)?(?:(?:std|__gnu_pbds)::\s*)?[A-Za-z_]\w*\s*<[^;{}]*>$/;

function isDeclarationBefore(before: string): boolean {
  return DECL_BUILTIN_RE.test(before) || DECL_TEMPLATE_RE.test(before) || DECL_TEMPLATE_TIGHT_RE.test(before);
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
      const rawBefore = line.slice(0, m.index);
      const before = rawBefore.trimEnd();
      if (NOT_BASE.has(first) || before.endsWith('->') || /\boperator\s*$/.test(before)) continue;
      if (before.endsWith('.')) continue; // a.b[i] 已经作为整体匹配
      // 结构化绑定 auto [a, b] / auto&& [a, b] 不是下标
      if (/\bauto\s*(?:&&|&)?\s*$/.test(before)) continue;
      // 跳过数组声明（int dp[N][M]; / vector<int> g[N];），避免录制越界下标
      if (isDeclarationBefore(rawBefore) || isDeclarationBefore(before)) continue;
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

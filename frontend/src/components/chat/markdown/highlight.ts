/**
 * Prism 高亮注册表（线 A · 仅进 chat 路由 chunk）。
 *
 * ── 加载策略（对齐 PLAN §3.2）──────────────────────────────
 *   · 核心语言（markup/css/clike/javascript）随 prismjs 主包，无需额外引入；
 *   · 常用语言（typescript/json/bash/python/rust/go/java/sql/yaml）**静态**随
 *     chat chunk——对话里出现频率高，首次渲染即高亮，无闪烁；
 *   · 其余语言**动态 import**（独立 lazy chunk），未加载时先按纯文本渲染，加载
 *     完成后触发一次重渲染补色（对齐 demo「未注册语言触发一次重渲染」）。
 *
 * ── 安全 ───────────────────────────────────────────────────
 *   `Prism.highlight` 自身对代码做 HTML 转义（`<` → `&lt;` 等），返回的 HTML
 *   可直接交给 `dangerouslySetInnerHTML`，不会执行上游内容。
 */
import Prism from 'prismjs';

// 关掉 Prism 的「导入即扫描整页 DOM 自动高亮」：我们只用 `Prism.highlight`
// 对单块代码按需高亮。不关的话，prism.js 在浏览器里导入后会 rAF 一次
// `highlightAll(document)`，与 React 受控渲染抢 DOM。
Prism.manual = true;

// 静态语言（仅保留最高频的 typescript / json，其余语言全部按需动态加载，瘦身约 60-90 kB）
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-json';

/** 语言别名 → Prism 规范 id（markdown infostring 常见写法） */
const ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  py: 'python',
  rs: 'rust',
  yml: 'yaml',
  'c++': 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  html: 'markup',
  xml: 'markup',
  svg: 'markup',
  vue: 'markup',
  objc: 'objectivec',
  md: 'markdown',
  ps1: 'powershell',
  rb: 'ruby',
  kt: 'kotlin',
  tex: 'latex',
  gql: 'graphql',
  proto: 'protobuf',
  golang: 'go',
};

/**
 * 允许**动态加载**的语言 id 静态 loader 映射。
 *
 * Vite / Rollup 无法静态分析裸包名的模板字面量 `import(\`prismjs/components/prism-${id}.js\`)`，
 * 生产构建会漏发所有 chunk 并在运行时抛 TypeError。改用显式静态映射后，Rollup 会为
 * 每种语言生成独立按需 lazy chunk；同时只认映射表内的白名单 key，避免上游内容影响解析面。
 */
const DYNAMIC_LOADERS: Record<string, () => Promise<unknown>> = {
  bash: () => import('prismjs/components/prism-bash.js'),
  c: () => import('prismjs/components/prism-c.js'),
  cpp: () => import('prismjs/components/prism-cpp.js'),
  csharp: () => import('prismjs/components/prism-csharp.js'),
  dart: () => import('prismjs/components/prism-dart.js'),
  diff: () => import('prismjs/components/prism-diff.js'),
  docker: () => import('prismjs/components/prism-docker.js'),
  go: () => import('prismjs/components/prism-go.js'),
  graphql: () => import('prismjs/components/prism-graphql.js'),
  haskell: () => import('prismjs/components/prism-haskell.js'),
  ini: () => import('prismjs/components/prism-ini.js'),
  java: () => import('prismjs/components/prism-java.js'),
  jsx: () => import('prismjs/components/prism-jsx.js'),
  kotlin: () => import('prismjs/components/prism-kotlin.js'),
  latex: () => import('prismjs/components/prism-latex.js'),
  lua: () => import('prismjs/components/prism-lua.js'),
  makefile: () => import('prismjs/components/prism-makefile.js'),
  markdown: () => import('prismjs/components/prism-markdown.js'),
  matlab: () => import('prismjs/components/prism-matlab.js'),
  nginx: () => import('prismjs/components/prism-nginx.js'),
  objectivec: () => import('prismjs/components/prism-objectivec.js'),
  perl: () => import('prismjs/components/prism-perl.js'),
  php: () => import('prismjs/components/prism-php.js'),
  powershell: () => import('prismjs/components/prism-powershell.js'),
  protobuf: () => import('prismjs/components/prism-protobuf.js'),
  python: () => import('prismjs/components/prism-python.js'),
  r: () => import('prismjs/components/prism-r.js'),
  ruby: () => import('prismjs/components/prism-ruby.js'),
  rust: () => import('prismjs/components/prism-rust.js'),
  scala: () => import('prismjs/components/prism-scala.js'),
  scss: () => import('prismjs/components/prism-scss.js'),
  sql: () => import('prismjs/components/prism-sql.js'),
  swift: () => import('prismjs/components/prism-swift.js'),
  toml: () => import('prismjs/components/prism-toml.js'),
  tsx: () => import('prismjs/components/prism-tsx.js'),
  yaml: () => import('prismjs/components/prism-yaml.js'),
};

/** 某些语言组件依赖别的语法先注册（否则 import 时抛错） */
const DEPS: Record<string, string[]> = {
  tsx: ['typescript', 'jsx'],
  jsx: ['markup', 'javascript'],
  cpp: ['c'],
  objectivec: ['c'],
  scss: ['css'],
};

/** markdown 里 `language-xxx` 的 xxx 归一成 Prism 规范 id */
export function normalizeLang(raw: string | undefined | null): string {
  if (!raw) return '';
  const key = raw.trim().toLowerCase();
  return ALIASES[key] ?? key;
}

/** 该语言语法是否已注册（已注册才能高亮） */
export function isLanguageReady(lang: string): boolean {
  const id = normalizeLang(lang);
  return Boolean(id && Prism.languages[id]);
}

/**
 * 按需加载某语言语法。已在内存则立即 resolve。
 *
 * 返回是否最终可用（加载失败 / 非白名单语言 → false，调用方降级纯文本）。
 */
export async function ensureLanguage(raw: string): Promise<boolean> {
  const id = normalizeLang(raw);
  if (!id) return false;
  if (Prism.languages[id]) return true;
  const loader = Object.prototype.hasOwnProperty.call(DYNAMIC_LOADERS, id)
    ? DYNAMIC_LOADERS[id]
    : undefined;
  if (!loader) return false;
  try {
    // 先补依赖（缺依赖的组件在 import 时会读 `Prism.languages.xxx` 而抛错）
    for (const dep of DEPS[id] ?? []) {
      if (!Prism.languages[dep]) await ensureLanguage(dep);
    }
    await loader();
    return Boolean(Prism.languages[id]);
  } catch {
    return false;
  }
}

/**
 * 高亮一段代码为 HTML 字符串。语言未注册时返回 null（调用方渲染纯文本）。
 *
 * 只用 `Prism.highlight`（非 highlightAll），不会触发 Prism 对整页 DOM 的自动扫描。
 */
export function highlightCode(code: string, rawLang: string): string | null {
  const id = normalizeLang(rawLang);
  const grammar = id ? Prism.languages[id] : undefined;
  if (!grammar) return null;
  try {
    return Prism.highlight(code, grammar, id);
  } catch {
    return null;
  }
}

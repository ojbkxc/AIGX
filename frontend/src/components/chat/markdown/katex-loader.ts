/**
 * KaTeX 懒加载器（线 A · 100% 按需，对齐 PLAN §3.3）。
 *
 * ── 为什么必须懒加载 ───────────────────────────────────────
 *   KaTeX 运行时 JS ~70–100KB gzip + 多份 woff2 字体。若静态 import，它会随
 *   `rehype-katex` 一起进 chat 路由 chunk，等于给每个聊天用户预下载一套数学排版
 *   引擎——绝大多数消息根本没有公式。
 *
 * ── 机制 ───────────────────────────────────────────────────
 *   ① `hasMath()` 只做**廉价文本检测**：正文里是否出现 `$…$` / `$$…$$`（先剥掉
 *      代码围栏与行内 code，避免把 shell 的 `$PATH`、代码里的 `$var` 误判）；
 *   ② 命中才 `import('remark-math')` + `import('rehype-katex')` +
 *      `import('katex/dist/katex.min.css')`——三者各成独立 lazy chunk；
 *   ③ 未命中零成本：`$` 按普通字符渲染。
 *
 * 失败一律降级（返回 null），绝不让公式加载失败拖垮整条消息渲染。
 */
import type { PluggableList } from 'unified';

/** 数学插件对：remark 负责把 `$…$` 解析成 math 节点，rehype 负责用 KaTeX 渲染 */
export interface MathPlugins {
  remark: PluggableList;
  rehype: PluggableList;
}

let mathPromise: Promise<MathPlugins | null> | null = null;

/**
 * 正文是否含数学定界符（排除代码块/行内 code 内的 `$`）。
 *
 * 判据刻意保守：宁可漏判（用户看到 `$x$` 原文）也不要误判（白下载 100KB）。
 */
export function hasMath(content: string): boolean {
  if (!content.includes('$')) return false;
  // 剥掉 fenced code（``` … ```）与行内 code（`…`）——里面的 `$` 不是公式
  const stripped = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ');
  // 块级：$$ … $$（允许跨行）；行内：$…$（两端非空白）。
  // R3：单字符变量 `$x$` 是最常见写法，必须放行——内层用 `*` 而非 `+*`（0+ 个中间字符），
  // 同时保留「两端非空白」的防误判（排除 "$5 and $"、"$ PATH $" 这类）。
  return /\$\$[\s\S]+?\$\$/.test(stripped) || /\$[^\s$](?:[^$\n]*[^\s$])?\$/.test(stripped);
}

/**
 * 加载数学插件（带缓存，多次调用共享同一 Promise）。
 * 返回 null 表示加载失败——调用方保持纯文本渲染即可。
 */
export function loadMathPlugins(): Promise<MathPlugins | null> {
  if (mathPromise) return mathPromise;
  mathPromise = (async () => {
    try {
      const [remarkMathMod, rehypeKatexMod] = await Promise.all([
        import('remark-math'),
        import('rehype-katex'),
        // CSS 单独动态导入：失败也不影响插件本身（只是公式无字体/样式）
        import('katex/dist/katex.min.css').catch(() => undefined),
      ]);
      const remarkMath = (remarkMathMod as { default: unknown }).default;
      const rehypeKatex = (rehypeKatexMod as { default: unknown }).default;
      return {
        remark: [remarkMath] as PluggableList,
        rehype: [[rehypeKatex, { throwOnError: false, strict: false }]] as PluggableList,
      };
    } catch {
      // 允许下次重试（例如瞬态网络错误）
      mathPromise = null;
      return null;
    }
  })();
  return mathPromise;
}

/** 测试用：重置缓存（仅导出给单测，不参与生产逻辑） */
export function __resetMathCacheForTests(): void {
  mathPromise = null;
}

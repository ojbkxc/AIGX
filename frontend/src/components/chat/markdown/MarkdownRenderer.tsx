/**
 * MarkdownRenderer — react-markdown + remark-gfm（+ 懒加载数学）渲染树。
 *
 * ── 为什么用 react-markdown（PLAN §3.1）──────────────────
 *   基于 unified/remark/mdast，渲染 React 元素而非 HTML 字符串——天然无
 *   `dangerouslySetInnerHTML`（除代码高亮，见 CodeBlock 说明），XSS 面更小，
 *   且与 memo 友好。全部依赖只进 chat 路由 chunk（`App.tsx` 已 lazy 了 Chat）。
 *
 * ── 代码块 ─────────────────────────────────────────────────
 *   `code` 节点命中围栏（按 hast `position.start.line` 对齐源码围栏行）时渲染
 *   `CodeBlock`（banner + 复制 + 高亮），并把 `pre` 覆盖成透传（CodeBlock 自带
 *   `<pre>`，避免 `<pre><div>` 非法嵌套）。流式未闭合的围栏传 `closed=false`，
 *   CodeBlock 内退化为纯文本，闭合后再高亮一次（性能关键，PLAN §3.2）。
 *
 * ── 数学 ───────────────────────────────────────────────────
 *   正文含 `$…$`/`$$…$$` 才动态加载 remark-math + rehype-katex（见 katex-loader），
 *   未命中零成本。
 *
 * ── XSS ────────────────────────────────────────────────────
 *   不设 `skipHtml`：原始 HTML 由 react-markdown 转成**文本节点**（渲染为
 *   `&lt;script&gt;`，不执行），既保留旧实现「上游 HTML 当文本显示」的行为，
 *   也保住 MessageViewer.test 的 XSS 回归闸。全程无 `dangerouslySetInnerHTML`
 *   （代码高亮除外，Prism 自身转义）。
 */
import { memo, useEffect, useMemo, useState } from 'react';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { PluggableList } from 'unified';
import CodeBlock from './CodeBlock';
import { hasMath, loadMathPlugins } from './katex-loader';

export interface MarkdownRendererProps {
  content: string;
  /** 思考过程正文用降档排版（小一号、secondary 色） */
  variant?: 'body' | 'reasoning';
}

/** 一段围栏的元信息（行号 1-based，对齐 hast position） */
interface FenceInfo {
  openLine: number;
  lang: string;
  closed: boolean;
}

/**
 * 扫描源码围栏（``` 与 ~~~），记录每段的起始行 / 语言 / 是否闭合。
 *
 * 只用于「围栏块是否闭合」判定：未闭合的围栏在流式期间持续增长，不能每帧高亮。
 * 未闭合围栏必然是最后一段（其后所有内容都归它），因此只需标记最后一段。
 */
function parseFences(content: string): Map<number, FenceInfo> {
  const lines = content.split('\n');
  const map = new Map<number, FenceInfo>();
  let open: FenceInfo | null = null;
  let fenceChar = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '');
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const marker = m[1];
    if (!open) {
      open = { openLine: i + 1, lang: m[2].trim().split(/\s+/)[0] ?? '', closed: false };
      fenceChar = marker[0];
      map.set(open.openLine, open);
    } else if (marker[0] === fenceChar) {
      open.closed = true;
      open = null;
    }
  }
  // open !== null → 最后一段未闭合，已 set 进 map，closed 保持 false
  return map;
}

function toText(children: unknown): string {
  if (Array.isArray(children)) return children.map((c) => (typeof c === 'string' ? c : '')).join('');
  return typeof children === 'string' ? children : '';
}

function MarkdownRendererImpl({ content, variant = 'body' }: MarkdownRendererProps): JSX.Element {
  const fences = useMemo(() => parseFences(content), [content]);
  const needsMath = useMemo(() => hasMath(content), [content]);
  const [mathPlugins, setMathPlugins] = useState<{ remark: PluggableList; rehype: PluggableList } | null>(null);

  // 命中数学才加载插件（失败降级：保持纯文本）
  useEffect(() => {
    if (!needsMath || mathPlugins) return;
    let alive = true;
    void loadMathPlugins().then((plugins) => {
      if (alive && plugins) setMathPlugins(plugins);
    });
    return () => { alive = false; };
  }, [needsMath, mathPlugins]);

  const components = useMemo<Components>(() => ({
    // 代码块自带 <pre>，这里透传避免 <pre><div> 非法嵌套
    pre: ({ children }) => <>{children}</>,
    code: ({ node, className, children, ...rest }: React.ComponentProps<'code'> & ExtraProps) => {
      const line = node?.position?.start.line;
      const fence = line !== undefined ? fences.get(line) : undefined;
      if (fence) {
        return <CodeBlock code={toText(children)} lang={fence.lang} closed={fence.closed} />;
      }
      // 行内代码
      return (
        <code className={`md-inline-code ${className ?? ''}`.trim()} {...rest}>
          {children}
        </code>
      );
    },
    a: ({ node: _node, children, href, ...rest }: React.ComponentProps<'a'> & ExtraProps) => (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
    table: ({ children }) => (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    ),
  }), [fences]);

  const remarkPlugins = useMemo<PluggableList>(
    () => (mathPlugins ? [remarkGfm, ...mathPlugins.remark] : [remarkGfm]),
    [mathPlugins],
  );
  const rehypePlugins = useMemo<PluggableList>(
    () => (mathPlugins ? mathPlugins.rehype : []),
    [mathPlugins],
  );

  return (
    <div className={variant === 'reasoning' ? 'md-body md-body-sm' : 'md-body'}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

/** memo：流式期间非活动消息不重渲染（配合 MessageRow） */
const MarkdownRenderer = memo(MarkdownRendererImpl);
export default MarkdownRenderer;

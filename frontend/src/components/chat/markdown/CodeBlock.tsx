/**
 * CodeBlock — 代码块（banner：语言名 + 复制按钮 + Prism 高亮）。
 *
 * ── 只高亮「已闭合」的代码块（PLAN §3.2 性能关键）──────────
 *   流式期间未闭合的 fence 会随每个 delta 增长，若每帧重跑高亮会 O(n²)。因此
 *   `closed=false` 时**一律纯文本**渲染，闭合后（`closed=true`）才高亮一次。
 *   是否闭合由 `MarkdownRenderer` 依据源码行数判定后传入。
 *
 * ── 按需语言 ───────────────────────────────────────────────
 *   语言未注册时先纯文本，`ensureLanguage` 动态加载成功后 `setReady` 触发一次
 *   重渲染补色；失败则维持纯文本（不阻塞）。
 *
 * ── 安全 ───────────────────────────────────────────────────
 *   `Prism.highlight` 返回的 HTML 已对代码做转义；纯文本路径走 React 文本节点。
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import { copyText } from '../../../lib/clipboard';
import { ensureLanguage, highlightCode, isLanguageReady, normalizeLang } from './highlight';

export interface CodeBlockProps {
  code: string;
  /** markdown infostring（```后面的语言名） */
  lang?: string;
  /** 代码块是否已闭合（流式中未闭合 → 纯文本，不做高亮） */
  closed: boolean;
}

function CodeBlockImpl({ code, lang, closed }: CodeBlockProps): JSX.Element {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [langReady, setLangReady] = useState(() => isLanguageReady(lang ?? ''));

  // 语言语法按需加载：lang 变更时先同步就绪态（流式 ```py → ```python），未注册则动态 import
  useEffect(() => {
    const ready = isLanguageReady(lang ?? '');
    setLangReady(ready);
    if (!lang || ready) return;
    let alive = true;
    void ensureLanguage(lang).then((ok) => {
      if (alive && ok) setLangReady(true);
    });
    return () => { alive = false; };
  }, [lang]);

  // 只有「已闭合 + 语言就绪」才高亮；否则纯文本
  const html = useMemo(() => {
    if (!closed || !langReady) return null;
    return highlightCode(code, lang ?? '');
  }, [code, lang, closed, langReady]);

  const displayLang = normalizeLang(lang) || 'text';

  const onCopy = (): void => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="md-code-block" data-testid="md-code-block">
      <div className="md-code-block-banner">
        <span className="md-code-lang">{displayLang}</span>
        <button
          type="button"
          className="md-code-copy"
          title={copied ? t('已复制') : t('复制代码')}
          aria-label={t('复制代码')}
          onClick={onCopy}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('已复制') : t('复制')}</span>
        </button>
      </div>
      <pre className="md-code-pre">
        {html !== null ? (
          // 高亮 HTML 已由 Prism 转义，可安全注入
          <code className={`language-${displayLang}`} dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code className={`language-${displayLang}`}>{code}</code>
        )}
      </pre>
    </div>
  );
}

/** memo：流式期间只有最后一条代码块在变，历史代码块不该重渲染 */
const CodeBlock = memo(CodeBlockImpl);
export default CodeBlock;

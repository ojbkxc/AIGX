import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import MarkdownRenderer from './chat/markdown/MarkdownRenderer';
import './MessageViewer.css';

/**
 * MessageViewer — 消息可读渲染（线 A 改版）。
 *
 * 对外 props 保持 `{ content, reasoning }` 不变（`ChatBubble` 依赖它，零改动即
 * 受益），新增两个**可选** props 让调用方驱动「思考进行中」的 shimmer 与用时：
 *   · `reasoningStatus`：`streaming`（正在思考）/ `done`（已思考）/ `stopped`（已停止）
 *   · `reasoningMs`：思考用时（ms），done/stopped 时展示「已思考（用时 N 秒）」
 *
 * 正文渲染换成 `MarkdownRenderer`（react-markdown + GFM + 按需 KaTeX），
 * 代码块带语言标签 / 复制 / 语法高亮。组件 `memo`：流式期间非活动消息不重渲染。
 */

export interface MessageViewerProps {
  /** 正文（已不含 reasoning，由 SSE 层拆分） */
  content: string;
  /** DeepSeek 式深度思考块：默认收起、可展开 */
  reasoning?: string;
  /** 思考块状态（缺省按 done 处理，保持向后兼容） */
  reasoningStatus?: 'streaming' | 'done' | 'stopped';
  /** 思考用时（ms），用于「已思考（用时 N 秒）」 */
  reasoningMs?: number;
}

function formatSeconds(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const s = ms / 1000;
  // <10s 保留一位小数，否则取整；避免「用时 0.0 秒」这种抖动
  return s < 10 ? s.toFixed(1).replace(/\.0$/, '') : String(Math.round(s));
}

function ReasoningBlock({
  reasoning,
  status,
  ms,
}: {
  reasoning: string;
  status: 'streaming' | 'done' | 'stopped';
  ms?: number;
}): JSX.Element {
  const { t } = useTranslation();
  // 进行中默认展开（用户想看正在想什么），完成后默认收起
  const [open, setOpen] = useState(status === 'streaming');
  // R7：用户手动开合过就不再被「完成即收起」自动覆盖。
  const userToggled = useRef(false);

  // R7：流式结束（streaming→done/stopped）时自动收起，与「重新载入即收起」一致。
  // 仅在用户没手动干预过时生效——用户主动展开查看思考过程不应被强制收回。
  useEffect(() => {
    if (status !== 'streaming' && !userToggled.current) setOpen(false);
  }, [status]);

  const toggleOpen = (): void => {
    userToggled.current = true;
    setOpen((v) => !v);
  };

  const label = useMemo(() => {
    if (status === 'streaming') return t('正在思考');
    if (status === 'stopped') return t('已停止');
    const secs = formatSeconds(ms);
    return secs ? t('已思考（用时 {{s}} 秒）', { s: secs }) : t('已思考');
  }, [status, ms, t]);

  return (
    <div className={`md-reasoning md-reasoning-${status} ${open ? 'open' : ''}`} data-testid="reasoning-block">
      <button
        type="button"
        className="md-reasoning-head"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        <span className={`md-reasoning-dot md-reasoning-dot-${status}`} aria-hidden="true" />
        <span className={`md-reasoning-label ${status === 'streaming' ? 'md-shimmer' : ''}`}>{label}</span>
        {open ? <ChevronDown size={14} className="md-reasoning-chevron" /> : <ChevronRight size={14} className="md-reasoning-chevron" />}
      </button>
      {open ? (
        <div className="md-reasoning-body">
          <MarkdownRenderer content={reasoning} variant="reasoning" />
        </div>
      ) : null}
    </div>
  );
}

function MessageViewerImpl({
  content,
  reasoning,
  reasoningStatus = 'done',
  reasoningMs,
}: MessageViewerProps): JSX.Element {
  return (
    <div className="message-viewer">
      {/* R6：纯空白 reasoning 不是有效思考内容，不渲染空的「已思考」块 */}
      {reasoning && reasoning.trim() ? (
        <ReasoningBlock reasoning={reasoning} status={reasoningStatus} ms={reasoningMs} />
      ) : null}
      {content ? (
        <div className="message-viewer-body">
          <MarkdownRenderer content={content} />
        </div>
      ) : null}
    </div>
  );
}

const MessageViewer = memo(MessageViewerImpl);
export default MessageViewer;

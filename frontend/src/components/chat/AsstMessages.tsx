/**
 * /chat 的消息流渲染（线 A 改版，对齐 DeepSeek demo 的「不对称」视觉语言）。
 *
 * ── 两条视觉口径（对齐 DEMO-SPEC §3.1/§3.2）──────────────────
 *   · 用户消息 = 右侧浅底气泡（圆角 22、无头像、保留用户换行）；
 *   · 助手消息 = **不套气泡**，占满内容列、无头像、无底色，正文 16px/28
 *     纯 markdown。
 *
 * ── 性能（PLAN §4 硬伤①）──────────────────────────────────
 *   抽出 `MessageRow` 并 `memo`，key 用 `message.id ?? index`。流式期间
 *   `patchLast` 只替换最后一条消息对象，非最后一条的 `message` 引用不变 ⇒
 *   memo 命中、不重渲染。props 里只传稳定量（isCopied 布尔、稳定回调）。
 *
 * ── 保留的 AIGX 独有能力 ───────────────────────────────────
 *   · 工具卡（ToolCallCard，三态/参数结果复制/用量含估算角标）；
 *   · token 用量展示（无工具卡时用空 calls 的 ToolCallCard 兜底）；
 *   · 复制 / 编辑重发 / 重新生成 / 分叉 / 删除；
 *   · 错误态尾部内联 notice + 重试（缺口 23，复用 onRegenerate）。
 */
import { memo, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Check, Pencil, Trash2, RefreshCw, GitFork, AlertTriangle } from 'lucide-react';
import MessageViewer from '../MessageViewer';
import ToolCallCard, { UsageSummary, hasUsageNumbers } from './ToolCallCard';
import { ChatFileIcon } from '../../pages/chat-icons';
import { messageActions } from './asst-message-ops';
import type { DebugMessage } from './types';
import './asst-messages.css';
import { formatSize } from '../../lib/format';

/** 字节数 → 人性化尺寸（1 位小数，与 A2A `formatFileSize` 同口径）。 */

export interface AsstMessagesProps {
  messages: DebugMessage[];
  /** 会话当前模型（助手 who 行） */
  model: string;
  /** 生成中：禁止编辑/删除/重试 */
  busy: boolean;
  /** 正在被复制的那条（index） */
  copiedIndex: number | null;
  onCopy: (index: number) => void;
  onBeginEdit: (index: number) => void;
  onDelete: (index: number) => void;
  onRegenerate: (index: number) => void;
  onFork: (index: number) => void;
  /**
   * R4 接口位（可选）：按消息取「思考用时」（ms）。
   *
   * 本组件已把该值透传给 `MessageViewer.reasoningMs`；**接线在 Chat.tsx**
   * （需 SSE 层记录首个 reasoning 帧→完成帧时长）。缺省时思考面板维持
   * 「已思考」无秒数（向后兼容，不阻塞旧调用方）。Chat.tsx 归 fixer-composer。
   */
  reasoningMsOf?: (message: DebugMessage) => number | undefined;
  /**
   * 助手工具回路（对齐 A2A 确认卡）：待确认的助手消息 id。为该消息渲染
   * 「确认执行/取消」卡（仅当消息带 toolCalls 且还没有结果时）。
   */
  pendingConfirmId?: string | null;
  /** 确认后正在执行（按钮禁用） */
  confirmExecuting?: boolean;
  onConfirmTool?: (run: boolean) => void;
}

/** R2：流式占位符 `…` 不是正文（Chat.tsx 建占位时写入，别处均按空处理）。 */
const PLACEHOLDER = '…';
function isPlaceholder(content: string): boolean {
  return content.trim() === PLACEHOLDER;
}
function hasContent(content: string): boolean {
  return content.trim().length > 0 && !isPlaceholder(content);
}

function timeLabel(timestamp?: number): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/** reasoning 折叠态：由消息级 toolState 推导，无需 Chat.tsx 额外传参 */
function reasoningStatusOf(message: DebugMessage): 'streaming' | 'done' | 'stopped' {
  if (message.toolState === 'streaming') return 'streaming';
  if (message.toolState === 'interrupted') return 'stopped';
  return 'done';
}

interface MessageRowProps {
  message: DebugMessage;
  index: number;
  isLast: boolean;
  model: string;
  busy: boolean;
  isCopied: boolean;
  onCopy: (index: number) => void;
  onBeginEdit: (index: number) => void;
  onDelete: (index: number) => void;
  onRegenerate: (index: number) => void;
  onFork: (index: number) => void;
  /** R4：思考用时（ms），由父级 `reasoningMsOf` 计算后透传给 MessageViewer */
  reasoningMs?: number;
  /** 助手工具回路：这条消息待工具确认（渲染确认卡） */
  pendingConfirm?: boolean;
  /** 确认后正在执行（按钮禁用） */
  confirmExecuting?: boolean;
  onConfirmTool?: (run: boolean) => void;
}

function MessageRowImpl({
  message,
  index,
  isLast,
  model,
  busy,
  isCopied,
  onCopy,
  onBeginEdit,
  onDelete,
  onRegenerate,
  onFork,
  reasoningMs,
  pendingConfirm,
  confirmExecuting,
  onConfirmTool,
}: MessageRowProps): JSX.Element {
  const { t } = useTranslation();
  const isUser = message.role === 'user';
  const toolState = message.toolState === 'interrupted'
    ? 'interrupted'
    : message.toolState === 'error'
      ? 'error'
      : message.toolState === 'streaming'
        ? 'streaming'
        : 'done';

  if (isUser) {
    // 判据统一走 `asst-message-ops.ts`：忙碌时编辑/删除不渲染、空消息不给复制。
    const actions = messageActions({ role: 'user', content: message.content, isLast, busy });
    return (
      <div className={`asst-msg user${isLast ? ' asst-msg-last' : ''}`}>
        <div className="asst-msg-usercol">
          <div className="asst-bubble">
            {message.attachments?.length ? (
              <div className="asst-msg-atts">
                {message.attachments.map((attachment, i) => (
                  <div className="asst-msg-att" key={i}>
                    {attachment.kind === 'image' && (
                      <img className="asst-msg-shot" src={attachment.url} alt={t('图片 {{n}}', { n: i + 1 })} loading="lazy" />
                    )}
                    {attachment.kind === 'video' && <video className="asst-msg-shot" src={attachment.url} controls muted />}
                    {attachment.kind === 'audio' && <audio src={attachment.url} controls />}
                  </div>
                ))}
              </div>
            ) : null}
            {message.files?.length ? <AsstFileChips files={message.files} /> : null}
            {message.content ? <p>{message.content}</p> : null}
          </div>
          <div className="asst-msg-acts">
            {actions.copy && (
              <button type="button" className="asst-msg-act" title={t('复制')} aria-label={t('复制')} onClick={() => onCopy(index)}>
                {isCopied ? <Check size={12} /> : <Copy size={12} />}
              </button>
            )}
            {actions.edit && (
              <button type="button" className="asst-msg-act" title={t('编辑并重发')} aria-label={t('编辑并重发')} onClick={() => onBeginEdit(index)}>
                <Pencil size={12} />
              </button>
            )}
            {actions.remove && (
              <button type="button" className="asst-msg-act" title={t('删除这条')} aria-label={t('删除这条')} onClick={() => onDelete(index)}>
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const actions = messageActions({
    role: 'assistant',
    content: message.content,
    streaming: message.toolState === 'streaming',
    isLast,
    busy,
    hasToolCalls: Boolean(message.toolCalls?.length),
  });
  const streamingLast = isLast && message.toolState === 'streaming';
  const showErrorNotice = message.toolState === 'error';
  const hasPartialReply = hasContent(message.content) || Boolean(message.reasoning?.trim() || message.toolCalls?.length);
  const canRetry = showErrorNotice && isLast && !busy;

  return (
    <div className={`asst-msg bot${isLast ? ' asst-msg-last' : ''}`}>
      <div className="asst-msg-body">
        <div className="asst-msg-who">
          {/* 群聊角色归属（批 4）：消息带 character 时 who 行显示角色名+头像，
              不带则维持模型名/「助手」——只在 AsstMessages 内部读，零 Chat.tsx 改动 */}
          {message.character ? (
            <b className="asst-msg-char">
              {message.character.avatar.trim() ? (
                /^(https?:|data:|\/)/.test(message.character.avatar.trim()) ? (
                  <img src={message.character.avatar.trim()} alt="" />
                ) : (
                  <em>{message.character.avatar.trim()}</em>
                )
              ) : null}
              <span>{message.character.name || t('角色')}</span>
            </b>
          ) : (
            <b>{message.model || model || t('助手')}</b>
          )}
          {message.createdAt != null ? <span>{timeLabel(message.createdAt)}</span> : null}
          {/* 中止标记只出现一处：有工具卡时由卡片「停止」徽标承担 */}
          {message.toolState === 'interrupted' && !message.toolCalls?.length && (
            <em className="asst-msg-flag stop" data-testid="msg-stopped">{t('已停止生成')}</em>
          )}
        </div>

        {/* R2：占位符 `…` 视作空——纯思考阶段不该在正文区多出一个「…」。
            分支顺序：有正文→正文（含思考）；无正文但有思考→只渲染思考面板；
            否则流式中→光标；都没有→不渲染。 */}
        {hasContent(message.content)
          ? <MessageViewer content={message.content} reasoning={message.reasoning} reasoningStatus={reasoningStatusOf(message)} reasoningMs={reasoningMs} />
          : message.reasoning && message.reasoning.trim()
            ? <MessageViewer content="" reasoning={message.reasoning} reasoningStatus={reasoningStatusOf(message)} reasoningMs={reasoningMs} />
            : message.toolState === 'streaming'
              ? <span className="asst-caret" />
              : null}

        {/* AIGX 独有：工具调用卡。有真实调用时，usage 仍随卡片收尾（e2e 形状用例
            断言 usage-summary 在 card 内）——语义上也属于这一轮工具往返。 */}
        {message.toolCalls?.length ? (
          <ToolCallCard calls={message.toolCalls} state={toolState} usage={hasUsageNumbers(message.usage) ? message.usage : undefined} />
        ) : null}

        {pendingConfirm && message.toolCalls?.length && !message.toolResults?.length ? (
          <div className="asst-confirm-card" data-testid="tool-confirm-card">
            <div className="asst-confirm-head">
              <span className="asst-confirm-title">{t('待确认 · 工具执行')}</span>
              <span className="asst-confirm-count">{message.toolCalls.length} {t('次调用')}</span>
            </div>
            <div className="asst-confirm-body">
              <div className="asst-confirm-lead">
                {t('模型想调用下列工具。确认后立即执行并把结果回灌给模型继续回答；取消则不做任何改动。')}
              </div>
              <div className="asst-confirm-list">
                {message.toolCalls.map((call) => (
                  <div className="asst-confirm-row" key={call.index}>
                    <span className="asst-confirm-name">{call.name || t('未命名工具')}</span>
                    <code className="asst-confirm-args">{call.arguments || '{}'}</code>
                  </div>
                ))}
              </div>
            </div>
            <div className="asst-confirm-foot">
              <span className="asst-confirm-hint">{t('确认后立即生效，执行结果会记录在这条消息里')}</span>
              <span className="asst-confirm-actions">
                <button
                  type="button"
                  className="asst-confirm-btn asst-confirm-cancel"
                  disabled={confirmExecuting}
                  onClick={() => onConfirmTool?.(false)}
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  className="asst-confirm-btn asst-confirm-run"
                  disabled={confirmExecuting}
                  onClick={() => onConfirmTool?.(true)}
                >
                  {confirmExecuting ? t('执行中…') : t('确认执行')}
                </button>
              </span>
            </div>
          </div>
        ) : null}

        {/* R1/R5：**无工具调用**时的用量才独立成行（此前的 bug 正是用空 calls 的
            工具卡兜底承载用量，导致每条普通回答都显示「工具调用 0 完成」）。
            空 usage `{}` 经 hasUsageNumbers 过滤，不渲染空区。 */}
        {!message.toolCalls?.length && hasUsageNumbers(message.usage) ? (
          <UsageSummary usage={message.usage!} standalone />
        ) : null}

        {showErrorNotice ? (
          <div className="asst-msg-notice" data-testid="msg-error" role="status">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{hasPartialReply ? t('回复中断，已保留收到的内容。') : t('没有收到回复内容')}</span>
            {canRetry && (
              <button type="button" className="asst-msg-retry" onClick={() => onRegenerate(index)}>
                <RefreshCw size={12} aria-hidden="true" />
                {hasPartialReply ? t('重试并替换回复') : t('重试')}
              </button>
            )}
          </div>
        ) : null}

        {streamingLast ? null : (
          <div className="asst-msg-acts">
            {actions.copy && (
              <button type="button" className="asst-msg-act" title={t('复制')} aria-label={t('复制')} onClick={() => onCopy(index)}>
                {isCopied ? <Check size={12} /> : <Copy size={12} />}
              </button>
            )}
            {actions.regenerate && !showErrorNotice && (
              <button type="button" className="asst-msg-act" title={t('重新生成')} aria-label={t('重新生成')} onClick={() => onRegenerate(index)}>
                <RefreshCw size={12} />
              </button>
            )}
            {actions.fork && (
              <button type="button" className="asst-msg-act" title={t('从此条分叉')} aria-label={t('从此条分叉')} onClick={() => onFork(index)}>
                <GitFork size={12} />
              </button>
            )}
            {actions.remove && (
              <button type="button" className="asst-msg-act" title={t('删除这条')} aria-label={t('删除这条')} onClick={() => onDelete(index)}>
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** memo：流式期间只有最后一条在变，历史行 message 引用不变 ⇒ 不重渲染 */
const MessageRow = memo(MessageRowImpl);

/**
 * 长对话只渲染最近若干条：流式/重渲染时 DOM 数量不随历史线性增长。
 * 窗口始终贴着尾部（新消息进来不会把旧消息挤出视野），用户点「显示更早消息」
 * 才把更早的一段放进 DOM。index 仍是全量下标，复制/编辑等回调语义不变。
 */
export const MESSAGE_WINDOW = 60;
const WINDOW_STEP = 60;

export default function AsstMessages({
  messages,
  model,
  busy,
  copiedIndex,
  onCopy,
  onBeginEdit,
  onDelete,
  onRegenerate,
  onFork,
  reasoningMsOf,
  pendingConfirmId,
  confirmExecuting,
  onConfirmTool,
}: AsstMessagesProps): JSX.Element {
  const { t } = useTranslation();
  const [visibleCount, setVisibleCount] = useState(MESSAGE_WINDOW);
  const itemsRef = useRef<HTMLDivElement>(null);
  const lastIndex = messages.length - 1;
  const start = Math.max(0, messages.length - visibleCount);
  const hiddenCount = start;
  // 展开更早消息时把被撑高的位移补回来：否则插入的几十条会把用户当前读的
  // 那条猛地推到视野外（等效「跳到更早处」）。滚动容器由页面给出。
  const revealEarlier = (): void => {
    const box = itemsRef.current;
    const anchor = box?.firstElementChild as HTMLElement | null;
    const scroller = anchor?.closest('.asst-scroll, .chat-scroll, .main-content') as HTMLElement | null;
    const before = anchor?.getBoundingClientRect().top ?? 0;
    setVisibleCount((n) => n + WINDOW_STEP);
    if (!scroller) return;
    requestAnimationFrame(() => {
      const after = itemsRef.current?.firstElementChild?.getBoundingClientRect().top ?? before;
      const delta = after - before;
      if (delta !== 0) scroller.scrollTop += delta;
    });
  };
  return (
    <>
      {hiddenCount > 0 && (
        <div className="asst-msg-earlier">
          <button
            type="button"
            className="asst-msg-earlier-btn"
            onClick={revealEarlier}
          >
            {t('显示更早消息')}
          </button>
          <span>{t('还有 {{n}} 条更早的消息未显示', { n: hiddenCount })}</span>
        </div>
      )}
      <div className="asst-msg-items" ref={itemsRef}>
      {messages.slice(start).map((message, offset) => {
        const index = start + offset;
        return (
          <MessageRow
            // 稳定 key：id 优先，旧会话/未接线路径回退下标
            key={message.id ?? index}
            message={message}
            index={index}
            isLast={index === lastIndex}
            model={model}
            busy={busy}
            isCopied={copiedIndex === index}
            onCopy={onCopy}
            onBeginEdit={onBeginEdit}
            onDelete={onDelete}
            onRegenerate={onRegenerate}
            onFork={onFork}
            reasoningMs={reasoningMsOf?.(message)}
            pendingConfirm={pendingConfirmId != null && message.id === pendingConfirmId}
            confirmExecuting={confirmExecuting}
            onConfirmTool={onConfirmTool}
          />
        );
      })}
      </div>
    </>
  );
}

/** 用户消息里附件之外的文件条（JSON / .info 文本附件）。composer 也用此组件。 */
export function AsstFileChips({ files, onRemove }: {
  files: Array<{ name: string; size: number }>;
  onRemove?: (index: number) => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const names = useMemo(() => files.map((f, i) => `${f.name}-${i}`), [files]);
  if (!files.length) return null;
  return (
    <div className="asst-msg-files">
      {files.map((file, index) => (
        <span className="asst-msg-file" key={names[index]} title={file.name}>
          <ChatFileIcon size={13} />
          <span className="asst-msg-file-name">{file.name}</span>
          <span className="asst-msg-file-size">{formatSize(file.size)}</span>
          {onRemove && (
            <button
              type="button"
              className="asst-msg-file-x"
              title={t('移除')}
              aria-label={t('移除')}
              onClick={() => onRemove(index)}
            >
              ✕
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

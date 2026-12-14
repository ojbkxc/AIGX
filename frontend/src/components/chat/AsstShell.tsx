/**
 * /chat 的页面外壳三件套：左栏会话历史 / 顶栏 / 空态。
 *
 * 1:1 对齐 A2A v3.5.1 `islands/assistant-shell.tsx` 的分区与层级：
 *   · 左栏 = 头部「新对话」+ 列表（会话项 / 空态）+ 底部动作区；
 *   · 顶栏 = 会话标题 + 右侧设置入口（A2A 的 keyLabel 位在 AIGX 放模型名，
 *     因为 AIGX 没有 `/api/model-access/keys`，模型选择才是这一页的现实入口）；
 *   · 空态 = logo + 标题 + 一行说明 + 建议按钮网格 + 可选警告条。
 *
 * ── AIGX 独有项（A2A 没有，不许因对齐而消失）─────────────────
 *   · 会话项上的「自动/手工」命名来源徽标、父会话追溯、行内重命名、分叉；
 *   · 顶栏的「调试」入口（ChatDebugger 的入口，A2A 无此概念）。
 * 这些都以附加元素的形式挂在 A2A 的位置上，不改变 A2A 的分区顺序。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, BookOpen, Code2, FileText, GitFork, MoreHorizontal, PanelLeft, Pencil, PenSquare, Trash2 } from 'lucide-react';
import {
  ChatChevronIcon,
  ChatLayersIcon,
  ChatSearchIcon,
  ChatSlidersIcon,
} from '../../pages/chat-icons';

export interface AsstSessionItem {
  id: string;
  title: string;
  /** 秒级时间戳（后端 ChatSessionSummary.updated_at 单位） */
  updated_at: number;
  model?: string;
  parent_session_id?: string | null;
  title_source?: string | null;
}

export interface AsstSidebarProps {
  sessions: AsstSessionItem[];
  activeId: string;
  disabled: boolean;
  onNew: () => void;
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onFork: (id: string) => void;
  onClear: () => void;
  onTitleSettings: () => void;
  /** AIGX 独有：后端「聊天设置」（管理接口，仅管理员渲染） */
  onChatSettings?: () => void;
}

/** 秒级时间戳 → 「今天 HH:MM」/「M月D日」；解析不出来就给空串（不编造时间）。 */
function timeLabel(updatedAt: number): string {
  if (!updatedAt) return '';
  const ms = updatedAt > 1e12 ? updatedAt : updatedAt * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

/** 会话所属时间段（demo 的「今天/昨天/7 天内/30 天内/更早」分组）。
 *  返回分组 key；渲染时再翻译成标题。时间戳按秒或毫秒自适应。 */
type TimeBucket = 'today' | 'yesterday' | 'week' | 'month' | 'older';
function timeBucket(updatedAt: number, now: number): TimeBucket {
  const ms = updatedAt > 1e12 ? updatedAt : updatedAt * 1000;
  if (!ms || Number.isNaN(ms)) return 'older';
  const dayMs = 86400_000;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayStart = startOfToday.getTime();
  if (ms >= todayStart) return 'today';
  if (ms >= todayStart - dayMs) return 'yesterday';
  // S-07：标签是「7 天内 / 30 天内」，边界应含第 7/第 30 天（此前 6/29 各少一天）。
  if (ms >= todayStart - 7 * dayMs) return 'week';
  if (ms >= todayStart - 30 * dayMs) return 'month';
  return 'older';
}

const BUCKET_ORDER: TimeBucket[] = ['today', 'yesterday', 'week', 'month', 'older'];
const BUCKET_LABEL: Record<TimeBucket, string> = {
  today: '今天',
  yesterday: '昨天',
  week: '7 天内',
  month: '30 天内',
  older: '更早',
};

export function AsstSidebar({
  sessions,
  activeId,
  disabled,
  onNew,
  onOpen,
  onRemove,
  onRename,
  onFork,
  onClear,
  onTitleSettings,
  onChatSettings,
}: AsstSidebarProps): JSX.Element {
  const { t } = useTranslation();
  /** 行内重命名态（AIGX 独有：A2A 只能删，不能改名） */
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  /** S-08：空标题提交时给出提示并**保留编辑态**（与 SessionDrawer 一致，不再静默关闭） */
  const [renameError, setRenameError] = useState('');
  /** 会话搜索（demo 的侧栏搜索框；按标题/模型子串过滤） */
  const [keyword, setKeyword] = useState('');

  const commitRename = (id: string): void => {
    const next = renameDraft.trim();
    // S-08：空标题 → 提示并留在编辑态（此前直接 setRenameId(null) 关闭、无反馈）
    if (!next) { setRenameError(t('标题不能为空')); return; }
    setRenameId(null);
    setRenameError('');
    onRename(id, next);
  };

  /** 过滤 + 按时间段分组（今天/昨天/7 天内/30 天内/更早），组内保持原顺序 */
  const groups = useMemo(() => {
    const key = keyword.trim().toLowerCase();
    const filtered = key
      ? sessions.filter((item) => (
        (item.title || '').toLowerCase().includes(key)
        || (item.model || '').toLowerCase().includes(key)
      ))
      : sessions;
    const now = Date.now();
    const buckets = new Map<TimeBucket, AsstSessionItem[]>();
    for (const item of filtered) {
      const bucket = timeBucket(item.updated_at, now);
      const list = buckets.get(bucket);
      if (list) list.push(item);
      else buckets.set(bucket, [item]);
    }
    return BUCKET_ORDER
      .map((bucket) => ({ bucket, items: buckets.get(bucket) ?? [] }))
      .filter((group) => group.items.length > 0);
  }, [sessions, keyword]);

  const renderItem = (item: AsstSessionItem): JSX.Element => {
    const active = item.id === activeId;
    return (
      <div className={`asst-side-item${active ? ' active' : ''}`} key={item.id}>
        {renameId === item.id ? (
          <>
            <input
              className="asst-side-rename"
              autoFocus
              value={renameDraft}
              aria-invalid={Boolean(renameError)}
              onChange={(event) => { setRenameDraft(event.target.value); setRenameError(''); }}
              onBlur={() => commitRename(item.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); commitRename(item.id); }
                if (event.key === 'Escape') { event.preventDefault(); setRenameId(null); setRenameError(''); }
              }}
            />
            {renameError && <span className="asst-side-rename-error">{renameError}</span>}
          </>
        ) : (
          <button
            type="button"
            className="asst-side-open"
            aria-current={active ? 'true' : undefined}
            onClick={() => onOpen(item.id)}
            title={item.title || t('未命名对话')}
          >
            <span className="asst-side-title">
              {item.title || t('未命名对话')}
              {item.title_source === 'user' && <span className="asst-side-tag">{t('手工')}</span>}
              {item.title_source === 'auto' && <span className="asst-side-tag">{t('自动')}</span>}
              {/* S-04：三态齐全——llm 标题此前无徽标，与「无来源」无法区分 */}
              {item.title_source === 'llm' && <span className="asst-side-tag">{t('LLM')}</span>}
              {item.parent_session_id && <span className="asst-side-tag fork">{t('分叉')}</span>}
            </span>
            <span className="asst-side-time">
              {timeLabel(item.updated_at)}
              {item.model ? ` · ${item.model}` : ''}
            </span>
          </button>
        )}
        <span className="asst-side-acts">
          <button
            type="button"
            className="asst-side-act"
            title={t('重命名')}
            aria-label={t('重命名')}
            disabled={disabled}
            onClick={() => { setRenameDraft(item.title || ''); setRenameId(item.id); }}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="asst-side-act"
            title={t('分叉此会话')}
            aria-label={t('分叉此会话')}
            disabled={disabled}
            onClick={() => onFork(item.id)}
          >
            <GitFork size={13} />
          </button>
          <button
            type="button"
            className="asst-side-act del"
            title={t('删除这条对话')}
            aria-label={t('删除这条对话')}
            disabled={disabled}
            onClick={() => onRemove(item.id)}
          >
            <Trash2 size={13} />
          </button>
        </span>
      </div>
    );
  };

  return (
    <aside className="asst-side" aria-label={t('历史对话')}>
      <div className="asst-side-head">
        {/* 生成中**不**置灰：点它要能给出「请先停止」的反馈（旧页面同口径）。
            静默禁用等于把「为什么点不动」藏起来 —— 行内动作才用 disabled。 */}
        <button type="button" className="asst-new" onClick={onNew} aria-keyshortcuts="Control+Shift+O Meta+Shift+O">
          <PenSquare size={16} />
          {t('新对话')}
        </button>
        {sessions.length > 0 && (
          <label className="asst-side-search">
            <ChatSearchIcon size={12} />
            <input
              type="search"
              value={keyword}
              placeholder={t('搜索对话…')}
              aria-label={t('搜索对话')}
              onChange={(event) => setKeyword(event.currentTarget.value)}
            />
          </label>
        )}
      </div>

      <div className="asst-side-list">
        {sessions.length === 0 && <div className="asst-side-empty">{t('还没有历史对话')}</div>}
        {sessions.length > 0 && groups.length === 0 && (
          <div className="asst-side-empty">{t('没有匹配的对话')}</div>
        )}
        {groups.map((group) => (
          <div className="asst-side-sect" key={group.bucket}>
            <div className="asst-side-sect-head">{t(BUCKET_LABEL[group.bucket])}</div>
            {group.items.map(renderItem)}
          </div>
        ))}
      </div>

      <div className="asst-side-foot">
        <button type="button" className="asst-side-link" disabled={disabled} onClick={onTitleSettings}>
          <ChatSlidersIcon size={12} />
          {t('标题总结设置')}
        </button>
        {onChatSettings && (
          <button type="button" className="asst-side-link" onClick={onChatSettings}>
            {t('聊天设置')}
          </button>
        )}
        {sessions.length > 0 && (
          <button type="button" className="asst-side-link danger" disabled={disabled} onClick={onClear}>
            {t('清空全部')}
          </button>
        )}
      </div>
    </aside>
  );
}

export interface AsstTopbarProps {
  title: string;
  /** 顶栏右侧的模型胶囊文案（A2A 此处是 API Key 标签） */
  modelLabel: string;
  onHistory?: () => void;
  leading?: ReactNode;
  extraAction?: ReactNode;
  onSettings: () => void;
  /** AIGX 独有：打开 ChatDebugger 调试视图 */
  onDebugger?: () => void;
  debuggerActive: boolean;
  /** 导出会话为 Markdown（可选；批 4 新增，不传不渲染按钮） */
  onExport?: () => void;
  /** 从对话反推角色卡（可选；批 6 新增，不传不渲染按钮） */
  onReverseCard?: () => void;
}

export function AsstTopbar({
  title,
  modelLabel,
  onHistory,
  leading,
  extraAction,
  onSettings,
  onDebugger,
  debuggerActive,
  onExport,
  onReverseCard,
}: AsstTopbarProps): JSX.Element {
  const { t } = useTranslation();
  /** S-06：窄屏（≤640px）顶栏操作收进「⋯」菜单，避免「调试/导出/反推/设置」
   *  折成两行。桌面端同一组按钮内联常显（CSS 控制显隐，功能入口一个不少）。 */
  const [moreOpen, setMoreOpen] = useState(false);
  const closeMore = (): void => setMoreOpen(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target)
          && !actions.current?.contains(event.target)) setMoreOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMoreOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [moreOpen]);
  return (
    <div className="asst-top">
      {leading}
      {onHistory && (
        <button
          type="button"
          className="asst-menu"
          title={t('会话列表')}
          aria-label={t('会话列表')}
          onClick={onHistory}
        >
          {/* B-03：与全局导航汉堡区分——会话列表用 PanelLeft 图标 */}
          <PanelLeft size={15} />
        </button>
      )}
      <h1 className="asst-title" title={title}>{title}</h1>
      <span className="spacer" />
      <span className="asst-top-model" title={modelLabel}>
        <ChatLayersIcon size={12} />
        {modelLabel || t('未选模型')}
      </span>
      {/* S-06：窄屏折叠触发器（桌面端由 CSS 隐藏） */}
      <button
        type="button"
        ref={trigger}
        className="asst-top-more-btn"
        aria-label={t('更多操作')}
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((open) => !open)}
      >
        <MoreHorizontal size={20} />
      </button>
      <div ref={actions} className={`asst-top-actions${moreOpen ? ' open' : ''}`}>
        {extraAction}
        {/* AIGX 独有：调试视图入口（SSE 报文 / tool_calls 调试面） */}
        {onDebugger && <button
          type="button"
          className={`asst-top-btn${debuggerActive ? ' on' : ''}`}
          title={t('调试视图（SSE 报文 / tool_calls）')}
          aria-pressed={debuggerActive}
          onClick={() => { onDebugger(); closeMore(); }}
        >
          {t('调试')}
        </button>}
        {/* 批 4：导出会话 Markdown（可选入口，调用方不传不渲染） */}
        {onExport ? (
          <button type="button" className="asst-top-btn" title={t('导出会话为 Markdown')} onClick={() => { onExport(); closeMore(); }}>
            {t('导出')}
          </button>
        ) : null}
        {/* 批 6：从对话反推角色卡（可选入口，调用方不传不渲染） */}
        {onReverseCard ? (
          <button type="button" className="asst-top-btn" title={t('从这段对话提取角色卡')} onClick={() => { onReverseCard(); closeMore(); }}>
            {t('反推角色卡')}
          </button>
        ) : null}
        <button type="button" className="asst-settings-btn" title={t('助手设置')} onClick={() => { onSettings(); closeMore(); }}>
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3.1" />
              <path d="M19.3 13.8l1.5 1.1-1.8 3-1.8-.6c-.5.4-1 .7-1.6.9l-.3 1.9h-3.5l-.3-1.9c-.6-.2-1.1-.5-1.6-.9l-1.8.6-1.8-3 1.5-1.1a7 7 0 0 1 0-1.9l-1.5-1.1 1.8-3 1.8.6c.5-.4 1-.7 1.6-.9l.3-1.9h3.5l.3 1.9c.6.2 1.1.5 1.6.9l1.8-.6 1.8 3-1.5 1.1c.05.32.07.63.07.95 0 .31-.02.62-.05.9z" />
            </g>
          </svg>
          {t('助手设置')}
        </button>
      </div>
    </div>
  );
}

const suggestionIcons = [BarChart3, FileText, Code2, BookOpen];

export interface AsstEmptyProps {
  suggestions: Array<{ title: string; sub?: string; content: string; icon?: number }>;
  onSelectSuggestion: (text: string) => void;
  /** 没有可发消息的模型时的提示（A2A 的警告位：模型读不出来 / 无工具） */
  warning?: ReactNode;
  failed?: string;
}

export function AsstEmpty({ suggestions, onSelectSuggestion, warning, failed }: AsstEmptyProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="asst-empty">
      <h3>{t('开始一个新对话')}</h3>
      <p>{t('输入消息或选择示例，确认后发送。')}</p>
      {suggestions.length > 0 && (
        <div className="asst-suggests">
          {suggestions.map((item, index) => {
            const Icon = item.icon == null ? null : suggestionIcons[item.icon];
            return (
            <button
              type="button"
              key={`${item.title}-${index}`}
              className="asst-suggest"
              onClick={() => onSelectSuggestion(item.content)}
              title={item.sub || item.content}
            >
              {Icon && <Icon size={16} strokeWidth={1.7} aria-hidden="true" />}
              <span className="asst-suggest-title">{item.title}</span>
              {item.sub && <span className="asst-suggest-sub">{item.sub}</span>}
            </button>
            );
          })}
        </div>
      )}
      {warning && <div className="asst-empty-warn">{warning}</div>}
      {failed && <div className="asst-empty-warn bad">{failed}</div>}
    </div>
  );
}

/** 供页面在顶栏折叠态里用的箭头（左栏收起时指向右，展开时指向左） */
export function AsstCollapseArrow({ collapsed }: { collapsed: boolean }): JSX.Element {
  return <ChatChevronIcon size={12} className={collapsed ? '' : 'flip'} />;
}

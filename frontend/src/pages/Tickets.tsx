import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useState, useEffect, useRef, useCallback, useMemo, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquarePlus, ChevronLeft, Send, X, Columns3 } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { isAdmin } from '../lib/utils';
import { supportOrderNumber } from '../lib/order-support';
import { Button, Card, Input, Select, Textarea, EmptyState, SkeletonTable, Badge } from '../components/ui';
import { Tooltip } from '../components/ui';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import { tableColcfgKey, tablePageSizeKey } from '../lib/storage-keys';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { TablePaginationFooter, useServerPaging, SERVER_PAGE_SIZES_100 } from '../components/ui/TableShell';
import PageHeader from '../components/PageHeader';
import { TicketQueues, TicketReview, type TicketQueue } from '../components/TicketAutomation';
import TicketThread, { needsHuman, ticketDate } from '../components/TicketThread';
import TicketOrderEvidence from '../components/TicketOrderEvidence';

const LS_PSZ = tablePageSizeKey('tickets');
const LS_TCOLS = tableColcfgKey('tickets');
/** 工单表列声明（submitter 仅 admin；主题/操作锁定） */
function ticketsColDefs(admin: boolean): TableColumnDef[] {
  return [
    ...(admin ? [{ key: 'submitter', label: '提交人', width: 160 }] : []),
    { key: 'subject', label: '主题', width: 240, locked: true },
    { key: 'priority', label: '优先级', align: 'center', width: 90 },
    { key: 'status', label: '状态', align: 'center', width: 90 },
    { key: 'reply', label: '回复状态', align: 'center', width: 100 },
    { key: 'created', label: '提交时间', width: 160 },
    { key: 'updated', label: '最后更新', width: 160 },
    { key: 'act', label: '操作', width: 100, locked: true },
  ];
}
import type { TicketItem } from '../types';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import './Tickets.css';

const LEVELS = [0, 1, 2] as const;

function levelText(t: (k: string) => string, level: number): string {
  if (level === 2) return t('高');
  if (level === 1) return t('中');
  return t('低');
}

function levelTone(level: number): 'danger' | 'warning' | 'neutral' {
  if (level === 2) return 'danger';
  if (level === 1) return 'warning';
  return 'neutral';
}

function statusBadge(t: (k: string) => string, status: number): JSX.Element {
  return status === 0
    ? <Badge tone="info">{t('处理中')}</Badge>
    : <Badge tone="neutral">{t('已关闭')}</Badge>;
}

function replyBadge(t: (k: string) => string, replyStatus: number): JSX.Element {
  return replyStatus === 1
    ? <Badge tone="warning">{t('待用户回复')}</Badge>
    : <Badge tone="info">{t('待客服回复')}</Badge>;
}

function fmtTime(ts: number | undefined): string {
  return ticketDate(ts)?.toLocaleString() ?? '—';
}

type DetailAction = 'reply' | 'close' | 'human' | 'archive';
const DETAIL_POLL_MS = 15_000;
const triageReasonLabels: Record<string, string> = {
  human_requested: '用户已申请人工客服。',
  api_docs: '匹配到 API 接入指南。',
  model_setup: '匹配到模型选择与配置说明。',
  wallet_location: '匹配到钱包和用量入口说明。',
  payment_review: 'AIGX 不支持退款。请核对原始订单和入账凭据，勿按留言直接调整额度。',
  billing_review: 'AIGX 不支持退款。请核对原始订单和入账凭据，勿按留言直接调整额度。',
};

function triageReason(reason: string): string {
  return Object.prototype.hasOwnProperty.call(triageReasonLabels, reason)
    ? triageReasonLabels[reason]
    : '需要查看工单上下文并人工核实。';
}

export default function Tickets(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const admin = isAdmin();
  const queryClient = useQueryClient();
  const location = useLocation();

  const [createUnconfirmed, setCreateUnconfirmed] = useState(false);

  // 列表态 / 详情态
  const [archiveConfirm, setArchiveConfirm] = useState<ConfirmState | null>(null);
  const [detail, setDetail] = useState<TicketItem | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, { text: string }>>(new Map());
  const replyText = detail ? drafts.get(detail.id)?.text ?? '' : '';
  const [refreshingDetail, setRefreshingDetail] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [detailError, setDetailError] = useState('');
  const detailGeneration = useRef(0);
  const detailReadSequence = useRef(0);
  const activeRead = useRef<number | null>(null);
  const mutationPending = useRef(false);
  const [pendingAction, setPendingAction] = useState<{ id: string; kind: DetailAction } | null>(null);

  // 新建工单表单
  const orderNo = admin ? null : supportOrderNumber((location.state as { orderSupport?: unknown } | null)?.orderSupport);
  const [showCreate, setShowCreate] = useState(() => Boolean(orderNo));
  const [createForm, setCreateForm] = useState(() => ({
    subject: orderNo ? t('订单求助：{{orderNo}}', { orderNo }) : '', level: 1, message: '',
  }));
  const [creating, setCreating] = useState(false);

  // 管理员列表筛选
  const [queue, setQueue] = useState<TicketQueue>('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [replyFilter, setReplyFilter] = useState<string>('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const keyword = query.trim();
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(keyword), keyword ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [keyword]);
  // 分页（管理员服务端真分页）：公共 hook 统一承担越界钳位 / size 变更回第 1 页 /
  // 筛选（状态/回复状态）与关键词变化回第 1 页。
  const { page, setPage, pageSize, size, setSize, total, setTotal, totalPages } = useServerPaging({
    key: LS_PSZ,
    // 后端工单列表单页上限 100（`AdminTicketQuery` size.clamp(1, 100)）：
    // 200 档会让响应只回 100 行而前端按 200 切页，翻页时跳过中间记录。
    sizes: SERVER_PAGE_SIZES_100,
    fallback: 20,
    resetDeps: [statusFilter, replyFilter, search, queue],
  });
  // 列设置已迁公共层（tableColumns v2；admin 形态进 defs）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, ticketsColDefs(admin)));
  useEffect(() => {
    // 登录态变化后 defs 形状变了：以新 defs 重读走演进
    setColState(readTableColumns(LS_TCOLS, ticketsColDefs(admin)));
  }, [admin]);
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const activeDefs = useMemo(() => ticketsColDefs(admin), [admin]);
  const commitCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, activeDefs)), [activeDefs]);
  const appliedCols = useMemo(() => applyTableColumns(colState, activeDefs), [colState, activeDefs]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = activeDefs.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(activeDefs.map((d) => [d.key, d.width])),
    lockedKeys: new Set(activeDefs.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });

  // 管理员关键词与其他筛选均由服务端在分页前应用。
  const listQuery = useQuery({
    queryKey: ['tickets', 'list', admin, page, size, statusFilter, replyFilter, search, queue],
    refetchInterval: (q) => q.state.data?.tickets.some((row) => row.ai_pending) ? 3500 : (admin ? 30_000 : false),
    queryFn: async (): Promise<{ tickets: TicketItem[]; total: number }> => {
      if (admin) {
        const params: Record<string, string | number> = { page, page_size: size };
        if (statusFilter !== '') params.status = Number(statusFilter);
        if (replyFilter !== '') params.reply_status = Number(replyFilter);
        if (search) params.search = search;
        if (queue) params.queue = queue;
        const res = await api.adminListTickets(params);
        if (res?.success !== true || !Array.isArray(res.data)) throw new Error('Invalid ticket list');
        const list = res.data;
        return {
          tickets: list,
          total: (res as unknown as { total?: number })?.total ?? list.length,
        };
      }
      const res = await api.listTickets();
      if (res?.success !== true || !Array.isArray(res.data)) throw new Error('Invalid ticket list');
      return { tickets: res.data, total: res.data.length };
    },
  });
  const tickets = listQuery.data?.tickets ?? [];
  // total 由查询回带，同步进分页 hook（totalPages 依赖它做越界钳位）
  useEffect(() => {
    if (listQuery.data) setTotal(listQuery.data.total);
  }, [listQuery.data, setTotal]);
  const loading = listQuery.isPending || (admin && keyword !== search);

  const loadDetail = useCallback(async (id: string, generation: number, silent = false) => {
    if (silent && (activeRead.current !== null || mutationPending.current)) return;
    const sequence = ++detailReadSequence.current;
    activeRead.current = sequence;
    if (!silent) setRefreshingDetail(true);
    const current = () => detailGeneration.current === generation && detailReadSequence.current === sequence;
    try {
      const res = admin ? await api.adminListTickets({ id }) : await api.listTickets(id);
      if (!current()) return;
      const ticket = Array.isArray(res?.data) ? res.data[0] : res?.data;
      if (res?.success !== true || !ticket || ticket.id !== id) throw new Error('Missing ticket detail');
      setDetail(ticket);
      if (!silent) setDetailError('');
    } catch {
      if (current() && !silent) setDetailError(t('无法打开工单。请重新打开，或刷新对话后再试。'));
    } finally {
      if (activeRead.current === sequence) activeRead.current = null;
      if (current() && !silent) setRefreshingDetail(false);
    }
  }, [admin, t]);

  const detailId = detail?.id;
  const detailStatus = detail?.status;
  const processing = Boolean(detail?.ai_pending && !detail.human_requested_at);
  useEffect(() => {
    if (!detailId || detailStatus !== 0) return;
    const generation = detailGeneration.current;
    const poll = () => {
      if (document.visibilityState === 'visible') void loadDetail(detailId, generation, true);
    };
    const timer = window.setInterval(poll, processing ? 2500 : DETAIL_POLL_MS);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [detailId, detailStatus, loadDetail, processing]);

  const openDetail = (id: string) => {
    setDetailError('');
    return loadDetail(id, ++detailGeneration.current);
  };

  const closeDetail = () => {
    ++detailGeneration.current;
    ++detailReadSequence.current;
    activeRead.current = null;
    setRefreshingDetail(false);
    setArchiveConfirm(null);
    setDetail(null);
    setDetailError('');
  };

  const setReplyText = (text: string) => {
    if (!detailId) return;
    setDrafts((old) => {
      const next = new Map(old);
      if (text) next.set(detailId, { text });
      else next.delete(detailId);
      return next;
    });
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!createForm.subject.trim()) {
      addToast(t('工单主题不能为空'), 'error');
      return;
    }
    if (!createForm.message.trim()) {
      addToast(t('工单内容不能为空'), 'error');
      return;
    }
    setCreating(true);
    setCreateUnconfirmed(false);
    try {
      const result = await api.createTicket({
        subject: createForm.subject.trim(),
        level: createForm.level,
        message: createForm.message.trim(),
      });
      if (result?.success !== true) throw new Error('Unconfirmed ticket creation');
      addToast(t('工单已提交'));
      setShowCreate(false);
      setCreateForm({ subject: '', level: 1, message: '' });
      if (result.data?.id && (result.data.ai_pending || result.data.support_outcome)) {
        await openDetail(result.data.id);
      }
      await listQuery.refetch();
    } catch {
      setCreateUnconfirmed(true);
    } finally {
      setCreating(false);
    }
  };

  const mutateDetail = async (kind: Exclude<DetailAction, 'archive'>) => {
    if (!detail || detail.status !== 0 || mutationPending.current) return;
    if (kind === 'human' && (admin || ticketDate(detail.human_requested_at))) return;
    const id = detail.id;
    const sentDraft = drafts.get(id);
    const message = sentDraft?.text.trim();
    if (kind === 'reply' && !message) {
      addToast(t('回复内容不能为空'), 'error');
      return;
    }
    const generation = detailGeneration.current;
    ++detailReadSequence.current; // read started before a write must not overwrite the confirmed state
    activeRead.current = null;
    setRefreshingDetail(false);
    mutationPending.current = true;
    setPendingAction({ id, kind });
    setDetailError('');
    try {
      if (kind === 'human') {
        const res = await api.requestTicketHuman(id);
        const at = res?.data?.human_requested_at;
        if (res?.success !== true || res.data?.id !== id || !ticketDate(at)) {
          throw new Error('Unconfirmed human support request');
        }
        if (detailGeneration.current === generation) {
          setDetail((current) => current?.id === id ? { ...current, human_requested_at: at, ai_pending: false, reply_status: 0, support_outcome: 'human_required' } : current);
        }
      } else {
        const res = kind === 'reply' && message
          ? await (admin ? api.adminReplyTicket(id, message) : api.replyTicket(id, message))
          : await (admin ? api.adminCloseTicket(id) : api.closeTicket(id));
        if (res?.success !== true || res.data?.id !== id) throw new Error('Unconfirmed ticket update');
        const saved = res.data;
        if (detailGeneration.current === generation) {
          setDetail((current) => current?.id === id ? { ...current, ...saved } : current);
        }
        if (kind === 'reply') {
          setDrafts((old) => {
            if (old.get(id) !== sentDraft) return old;
            const next = new Map(old);
            next.delete(id);
            return next;
          });
        }
        addToast(t(kind === 'reply' ? '回复成功' : '工单已关闭'));
      }
      void queryClient.invalidateQueries({ queryKey: ['tickets'] });
      if (detailGeneration.current === generation) await loadDetail(id, generation);
    } catch {
      if (detailGeneration.current === generation) {
        setDetailError(t(kind === 'human' ? '未能确认人工申请，请刷新对话确认状态。' : '未能确认操作结果，请刷新工单。'));
      }
    } finally {
      mutationPending.current = false;
      setPendingAction(null);
    }
  };

  const confirmArchive = () => {
    if (!detail || detail.status !== 1 || mutationPending.current) return;
    const id = detail.id;
    const generation = detailGeneration.current;
    setArchiveConfirm({
      title: t('删除已关闭工单？'),
      confirmText: t('删除工单'),
      danger: true,
      message: t('仅从当前列表移除，工单和对话记录仍会保留。'),
      onConfirm: async () => {
        if (detailGeneration.current !== generation || mutationPending.current) return;
        mutationPending.current = true;
        setPendingAction({ id, kind: 'archive' });
        try {
          const response = await (admin ? api.adminArchiveTicket(id) : api.archiveTicket(id));
          if (!response?.success) throw new Error('Unconfirmed ticket archive');
          await queryClient.invalidateQueries({ queryKey: ['tickets', 'list'] });
          setDrafts((old) => {
            if (!old.has(id)) return old;
            const next = new Map(old);
            next.delete(id);
            return next;
          });
          if (detailGeneration.current === generation) closeDetail();
          addToast(t('工单已从列表移除'));
        } catch {
          throw new Error(t('未能确认删除工单'));
        } finally {
          mutationPending.current = false;
          setPendingAction(null);
        }
      },
    });
  };

  // ── 详情视图 ──────────────────────────────────────────
  if (detail) {
    const closed = detail.status === 1;
    const waitingForHuman = ticketDate(detail.human_requested_at) !== null;
    const requiresHuman = needsHuman(detail);
    const awaitingOwnerConfirm = !admin && !waitingForHuman && detail.support_outcome === 'awaiting_user_confirmation';
    const triage = admin && !closed ? detail.support_triage : undefined;
    // Only use the authenticated detail's owner ID. Never derive a user or
    // an amount from the conversation, a suggestion, or the URL.
    const quotaUserId = admin && !closed && typeof detail.user_id === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(detail.user_id) ? detail.user_id : null;
    const activeAction = pendingAction?.id === detail.id ? pendingAction.kind : null;
    const disabled = pendingAction !== null;
    return (
      <div className="tk-detail">
        <div className="page-header">
          <button className="tk-back" type="button" onClick={closeDetail}>
            <ChevronLeft size={16} aria-hidden="true" />
            {t('返回')}
          </button>
          <h1>{detail.subject}</h1>
          <p>{t('工单')} #{String(detail.id).slice(0, 8)}</p>
        </div>

        {detailError && <div className="error-message" role="alert">{detailError}</div>}

        <Card
          className="tk-conversation"
          bodyClassName="tk-conversation-body"
          title={(
            <span className="tk-meta">
              {statusBadge(t, detail.status)}
              {!closed && (processing ? <Badge tone="info">{t('AI 处理中')}</Badge> : replyBadge(t, detail.reply_status))}
              <Badge tone={levelTone(detail.level)}>{levelText(t, detail.level)}</Badge>
              {admin && !closed && requiresHuman && <Badge tone="warning">{t('需人工')}</Badge>}
            </span>
          )}
          actions={(
            <Button variant="outline" size="sm" disabled={disabled || refreshingDetail}
              onClick={() => void loadDetail(detail.id, detailGeneration.current)}>
              {refreshingDetail ? t('刷新中…') : t('刷新对话')}
            </Button>
          )}
        >
          <TicketThread key={detail.id} messages={Array.isArray(detail.message) ? detail.message : []} admin={admin} />

          {admin && detail.ai_review && <TicketReview review={detail.ai_review} />}
          {processing && !closed && <p role="status" className="tk-outcome">
            {admin ? t('AI 正在核对，人工回复后自动处理会停止。') : t('AI 运维正在核对，你可以离开此页或直接申请人工。')}
          </p>}
          {closed ? (
            <div className="tk-reply-actions">
              <Button variant="outline" onClick={confirmArchive} disabled={disabled}>
                {t('删除工单')}
              </Button>
            </div>
          ) : (
            <>
              {triage && (
                <details className="tk-triage">
                  <summary>{triage.state === 'human_required' ? t('需人工核实') : t('查看规则建议')}</summary>
                  <p>{t(triageReason(triage.reason))}</p>
                  {triage.state === 'draft_ready' && triage.draft?.trim() && (
                    <>
                      <p className="tk-suggested-draft">{triage.draft}</p>
                      <Button size="sm" variant="outline" disabled={disabled || Boolean(replyText.trim())} onClick={() => {
                        if (!triage.draft || replyText.trim()) return;
                        setReplyText(triage.draft);
                        composer.current?.focus();
                      }}>{t('填入回复框')}</Button>
                    </>
                  )}
                  <p className="form-hint">{t('规则建议仅管理员可见，核对后手动发送。')}</p>
                </details>
              )}
              {admin && <TicketOrderEvidence key={detail.id} ticketId={String(detail.id)} />}
              {quotaUserId && (
                <div className="tk-quota-review">
                  <Link className="btn btn-outline btn-sm"
                    to={`/users?${new URLSearchParams({ user_id: quotaUserId })}`}
                    target="_blank" rel="noopener noreferrer">
                    {t('核对并补加额度')}
                  </Link>
                  <p className="form-hint">{t('工单留言不能作为加额授权。请核对订单或到账记录，再在用户管理中确认。')}</p>
                </div>
              )}
              {!admin && !processing && !waitingForHuman && detail.support_outcome === 'human_required' && (
                <p className="tk-outcome" role="status">{t('需人工客服核实，工单仍开放。')}</p>
              )}
              {awaitingOwnerConfirm && (
                <div className="tk-outcome">
                  <p>{detail.message?.some((message) => message.origin === 'ai_support')
                    ? t('这是 AI 运维的答复。解决了就点「已处理」，否则可以申请人工。')
                    : t('这条回复按固定规则生成。问题解决了吗？确认「已处理」后会关闭工单。')}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void mutateDetail('close')} disabled={disabled}>
                    {t('已处理')}
                  </Button>
                </div>
              )}
              <form className="tk-reply-box" aria-label={t('撰写回复')} onSubmit={(event) => {
                event.preventDefault();
                void mutateDetail('reply');
              }}>
                <label htmlFor="ticket-reply-message" className="sr-only">{t('回复内容')}</label>
                <textarea
                  id="ticket-reply-message"
                  ref={composer}
                  className="form-input"
                  placeholder={t('输入回复内容…')}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  rows={2}
                />
                <div className="tk-reply-actions">
                  {!admin && (
                    waitingForHuman ? <span role="status" className="tk-handoff-state">{t('已申请人工，等待客服回复')}</span> : (
                      <Button type="button" variant="outline" onClick={() => void mutateDetail('human')} disabled={disabled}>
                        {activeAction === 'human' ? t('正在申请…') : t('申请人工')}
                      </Button>
                    )
                  )}
                  <Button type="button" variant="outline" onClick={() => void mutateDetail('close')} disabled={disabled}>
                    <X size={15} aria-hidden="true" />
                    {t('关闭工单')}
                  </Button>
                  <Button type="submit" disabled={disabled || !replyText.trim() || (!admin && processing)}>
                    <Send size={15} aria-hidden="true" />
                    {activeAction === 'reply' ? t('发送中...') : t('发送回复')}
                  </Button>
                </div>
              </form>
            </>
          )}
        </Card>
        <ConfirmDialog state={archiveConfirm} onClose={() => setArchiveConfirm(null)} />
      </div>
    );
  }

  // ── 列表视图 ──────────────────────────────────────────
  return (
    <div>
      <PageHeader
        title={admin ? t('全部工单') : t('我的工单')}
        subtitle={t(admin ? '查看并处理用户反馈。' : '需要帮助？提交工单或查看回复。')}
      />

      {detailError && <div className="error-message" role="alert">{detailError}</div>}

      {admin && <TicketQueues queue={queue} onChange={value => {
        setQueue(value); setStatusFilter(''); setReplyFilter(''); setPage(1);
      }} />}
      {!admin && (
        <Card bodyClassName="">
          <Button onClick={() => setShowCreate((v) => !v)}>
            <MessageSquarePlus size={15} />
            {showCreate ? t('取消') : t('提交工单')}
          </Button>
        </Card>
      )}

      {!admin && showCreate && (
        <Card title={t('提交工单')}>
          <p className="form-hint">{t('AIGX 不支持退款。账目异常请说明时间和现象，切勿提交密钥、密码、验证码或完整兑换码。')}</p>
          {createUnconfirmed && (
            <div className="tk-request-error">
              <div className="error-message" role="alert">{t('未能确认提交。草稿已保留，请刷新工单列表确认后再提交。')}</div>
              <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()} disabled={listQuery.isFetching}>
                {t('刷新列表')}
              </Button>
            </div>
          )}
          <form onSubmit={handleCreate}>
            <div className="tk-create-grid">
              <Input
                label={t('主题')}
                placeholder={t('请输入主题')}
                value={createForm.subject}
                onChange={(e) => setCreateForm({ ...createForm, subject: e.target.value })}
              />
              <Select
                label={t('优先级')}
                value={createForm.level}
                onChange={(e) => setCreateForm({ ...createForm, level: Number(e.target.value) })}
              >
                {LEVELS.map((l) => (
                  <option key={l} value={l}>{levelText(t, l)}</option>
                ))}
              </Select>
            </div>
            <Textarea
              label={t('工单内容')}
              placeholder={t('请输入内容')}
              value={createForm.message}
              onChange={(e) => setCreateForm({ ...createForm, message: e.target.value })}
              rows={5}
            />
            <div style={{ marginTop: 16 }}>
              <Button type="submit" disabled={creating}>
                {creating ? t('提交中...') : t('提交工单')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      <Card
        title={`${admin ? t('全部工单') : t('我的工单')}${listQuery.isError || !listQuery.data ? '' : ` (${total})`}`}
        actions={
          admin ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div className="as-colset" ref={colPanelRef} style={{ position: 'relative', display: 'inline-block' }}>
              <Tooltip label={t('列设置（显隐 / 顺序 / 对齐 / 列宽拖动）')}>
                <button
                  type="button"
                  className={`btn btn-outline btn-sm${colPanelOpen ? ' as-colset-open' : ''}`}
                  onClick={() => setColPanelOpen((v) => !v)}
                  aria-label={t('列设置')}
                >
                  <Columns3 size={14} />
                </button>
              </Tooltip>
              {colPanelOpen && (
                <TableColumnSettings
                  open
                  onClose={() => setColPanelOpen(false)}
                  defs={activeDefs}
                  items={colState.items}
                  onChange={commitCols}
                  onReset={resetCols}
                  anchorRef={colPanelRef}
                />
              )}
            </div>
            <FilterDisclosure
              onResetAdvanced={() => {
                setStatusFilter('');
                setReplyFilter('');
                setPage(1);
              }}
              panelClassName="tk-filters" activeCount={[statusFilter, replyFilter].filter(Boolean).length}
              primary={<>
                  <Input
                    placeholder={t('搜索工单主题 / 提交人…')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    style={{ width: 200 }}
                  />
              </>}
            >
              <Select
                value={statusFilter}
                onChange={(e) => { setQueue(''); setStatusFilter(e.target.value); setPage(1); }}
                style={{ width: 120 }}
              >
                <option value="">{t('全部状态')}</option>
                <option value="0">{t('处理中')}</option>
                <option value="1">{t('已关闭')}</option>
              </Select>
              <Select
                value={replyFilter}
                onChange={(e) => { setQueue(''); setReplyFilter(e.target.value); setPage(1); }}
                style={{ width: 130 }}
              >
                <option value="">{t('全部回复状态')}</option>
                <option value="0">{t('待客服回复')}</option>
                <option value="1">{t('待用户回复')}</option>
              </Select>
            </FilterDisclosure>
            </div>
          ) : undefined
        }
      >
        {loading ? (
          <SkeletonTable columns={admin ? 8 : 7} rows={6} />
        ) : listQuery.isError ? (
          // P2-9：失败时单独渲染错误态（带重试），不与「暂无工单」空态同现
          <div className="tk-request-error">
            <div className="error-message" role="alert">
              {t('工单列表加载失败，请重试。')}
            </div>
            <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()} disabled={listQuery.isFetching}>
              {t('重试')}
            </Button>
          </div>
        ) : tickets.length === 0 ? (
          <EmptyState message={t('暂无工单')} icon="🎫" />
        ) : (
          <div className="table-wrapper">
            <table>
              <colgroup>
                {appliedCols.map((c) => (
                  <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {appliedCols.map((c, idx) => {
                    const grip = colResize.gripProps(c.key, {
                      isLast: idx === appliedCols.length - 1,
                      locked: c.locked,
                      defaultWidth: c.width,
                    });
                    return (
                      <th
                        key={c.key}
                        style={c.width != null ? { width: `${c.width}px` } : undefined}
                      >
                        {t(activeDefs.find((d) => d.key === c.key)?.label ?? c.key)}
                        {c.key !== 'subject' && c.key !== 'act' && (
                          <span className="as-col-grip" title={t('拖动调整列宽 · 双击还原')} {...grip} />
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {tickets.map((tk) => (
                  <tr key={tk.id}>
                    {admin && visibleKeySet.has('submitter') && (
                    <td>{tk.email || tk.user_id}</td>
                    )}
                    {visibleKeySet.has('subject') && (<td><strong>{tk.subject}</strong>{admin && tk.status === 0 && needsHuman(tk) && <span className="tk-row-human"><Badge tone="warning">{t('需人工')}</Badge></span>}</td>)}
                    {visibleKeySet.has('priority') && (
                    <td><Badge tone={levelTone(tk.level)}>{levelText(t, tk.level)}</Badge></td>
                    )}
                    {visibleKeySet.has('status') && (<td>{statusBadge(t, tk.status)}</td>)}
                    {visibleKeySet.has('reply') && (<td>{tk.status !== 0 ? '—' : tk.ai_pending ? <Badge tone="info">{t('AI 处理中')}</Badge> : tk.support_outcome === 'awaiting_user_confirmation' ? <Badge tone="warning">{t('等待用户确认')}</Badge> : replyBadge(t, tk.reply_status)}</td>)}
                    {visibleKeySet.has('created') && (<td>{fmtTime(tk.created_at)}</td>)}
                    {visibleKeySet.has('updated') && (<td>{fmtTime(tk.updated_at)}</td>)}
                    {visibleKeySet.has('act') && (
                    <td>
                      <Button variant="outline" size="sm" onClick={() => void openDetail(tk.id)}>
                        {t('展开详情')}
                      </Button>
                    </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {admin && !loading && !listQuery.isError && (
          <TablePaginationFooter
            total={total}
            page={page}
            totalPages={totalPages}
            size={pageSize}
            sizes={SERVER_PAGE_SIZES_100}
            onSizeChange={setSize}
            onPageChange={setPage}
          />
        )}
      </Card>
    </div>
  );
}
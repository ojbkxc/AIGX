import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useState, useEffect, useRef, useCallback, useMemo, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquarePlus, ChevronLeft, Send, X, Columns3 } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { asArray, isAdmin } from '../lib/utils';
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
import { TablePaginationFooter, useServerPaging, SERVER_PAGE_SIZES } from '../components/ui/TableShell';
import PageHeader from '../components/PageHeader';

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
import type { TicketItem, TicketMessageItem } from '../types';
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
  if (!ts) return '—';
  return new Date(ts > 1e12 ? ts : ts * 1000).toLocaleString();
}

export default function Tickets(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const admin = isAdmin();
  const queryClient = useQueryClient();
  const location = useLocation();

  const [error, setError] = useState('');

  // 列表态 / 详情态
  const [archiveConfirm, setArchiveConfirm] = useState<ConfirmState | null>(null);
  const [detail, setDetail] = useState<TicketItem | null>(null);
  const [messages, setMessages] = useState<TicketMessageItem[]>([]);
  const [replyText, setReplyText] = useState('');
  const [detailError, setDetailError] = useState('');
  const detailGeneration = useRef(0);
  const mutationPending = useRef(false);
  const [pendingAction, setPendingAction] = useState<{ id: string; kind: 'reply' | 'close' } | null>(null);

  // 新建工单表单
  const orderNo = admin ? null : supportOrderNumber((location.state as { orderSupport?: unknown } | null)?.orderSupport);
  const [showCreate, setShowCreate] = useState(() => Boolean(orderNo));
  const [createForm, setCreateForm] = useState(() => ({
    subject: orderNo ? t('订单求助：{{orderNo}}', { orderNo }) : '', level: 1, message: '',
  }));
  const [creating, setCreating] = useState(false);

  // 管理员列表筛选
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
    sizes: SERVER_PAGE_SIZES,
    fallback: 20,
    resetDeps: [statusFilter, replyFilter, search],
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
    queryKey: ['tickets', 'list', admin, page, size, statusFilter, replyFilter, search],
    queryFn: async (): Promise<{ tickets: TicketItem[]; total: number }> => {
      if (admin) {
        const params: Record<string, string | number> = { page, page_size: size };
        if (statusFilter !== '') params.status = Number(statusFilter);
        if (replyFilter !== '') params.reply_status = Number(replyFilter);
        if (search) params.search = search;
        const res = await api.adminListTickets(params);
        const data = res?.data;
        // P2-5：形状变更不再静默空白（开发态 console.error）
        const list = asArray<TicketItem>(data, '工单列表');
        return {
          tickets: list,
          total: (res as unknown as { total?: number })?.total ?? list.length,
        };
      }
      const res = await api.listTickets();
      const data = res?.data;
      const list = asArray<TicketItem>(data, '我的工单列表');
      return { tickets: list, total: list.length };
    },
  });
  const tickets = listQuery.data?.tickets ?? [];
  // total 由查询回带，同步进分页 hook（totalPages 依赖它做越界钳位）
  useEffect(() => {
    if (listQuery.data) setTotal(listQuery.data.total);
  }, [listQuery.data, setTotal]);
  const loading = listQuery.isPending || (admin && keyword !== search);
  // 读取失败：写入页面级 error（与原 loadList 失败口径一致）；
  // P2-9：列表恢复成功后清空该错误，避免「出错 + 有数据」永驻。
  useEffect(() => {
    if (listQuery.isError) {
      setError(listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error));
    } else if (listQuery.isSuccess) {
      setError('');
    }
  }, [listQuery.isError, listQuery.isSuccess, listQuery.error]);

  const loadDetail = async (id: string, generation: number) => {
    try {
      const res = admin ? await api.adminListTickets({ id }) : await api.listTickets(id);
      if (detailGeneration.current !== generation) return;
      const data = res?.data;
      const ticket = (Array.isArray(data) ? (data as unknown as TicketItem[])[0] : data) as TicketItem | undefined;
      if (!ticket) {
        addToast(t('工单不存在'), 'error');
        return;
      }
      setDetail(ticket);
      setMessages(Array.isArray(ticket.message) ? (ticket.message as TicketMessageItem[]) : []);
    } catch (err) {
      if (detailGeneration.current === generation) {
        setDetailError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const openDetail = (id: string) => {
    setDetailError('');
    setReplyText('');
    return loadDetail(id, ++detailGeneration.current);
  };

  const closeDetail = () => {
    ++detailGeneration.current;
    setArchiveConfirm(null);
    setDetail(null);
    setMessages([]);
    setReplyText('');
    setDetailError('');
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
    setError('');
    try {
      await api.createTicket({
        subject: createForm.subject.trim(),
        level: createForm.level,
        message: createForm.message.trim(),
      });
      addToast(t('工单已提交'));
      setShowCreate(false);
      setCreateForm({ subject: '', level: 1, message: '' });
      await listQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const mutateDetail = async (kind: 'reply' | 'close') => {
    if (!detail || mutationPending.current) return;
    const message = replyText.trim();
    if (kind === 'reply' && !message) {
      addToast(t('回复内容不能为空'), 'error');
      return;
    }
    const id = detail.id;
    const generation = detailGeneration.current;
    mutationPending.current = true;
    setPendingAction({ id, kind });
    setDetailError('');
    try {
      const res = kind === 'reply'
        ? await (admin ? api.adminReplyTicket(id, message) : api.replyTicket(id, message))
        : await (admin ? api.adminCloseTicket(id) : api.closeTicket(id));
      addToast(t(kind === 'reply' ? '回复成功' : '工单已关闭'));
      void queryClient.invalidateQueries({ queryKey: ['tickets', 'list'] });
      if (detailGeneration.current !== generation) return;
      if (res?.data) setDetail(res.data);
      if (kind === 'reply') setReplyText('');
      await loadDetail(id, generation);
    } catch (err) {
      if (detailGeneration.current === generation) {
        setDetailError(err instanceof Error ? err.message : String(err));
      } else {
        addToast(err instanceof Error ? err.message : String(err), 'error');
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
        if (detailGeneration.current !== generation) return;
        const response = await (admin ? api.adminArchiveTicket(id) : api.archiveTicket(id));
        if (!response?.success) throw new Error(t('未能确认删除工单'));
        await queryClient.invalidateQueries({ queryKey: ['tickets', 'list'] });
        if (detailGeneration.current === generation) closeDetail();
        addToast(t('工单已从列表移除'));
      },
    });
  };

  // ── 详情视图 ──────────────────────────────────────────
  if (detail) {
    const closed = detail.status === 1;
    return (
      <div>
        <div className="page-header">
          <button className="tk-back" type="button" onClick={closeDetail}>
            <ChevronLeft size={16} />
            {t('返回')}
          </button>
          <h1>{detail.subject}</h1>
          <p>{t('工单')} #{String(detail.id).slice(0, 8)}</p>
        </div>

        {detailError && <div className="error-message" role="alert">{detailError}</div>}

        <Card
          title={
            <div className="tk-meta">
              {statusBadge(t, detail.status)}
              {replyBadge(t, detail.reply_status)}
              <Badge tone={levelTone(detail.level)}>{levelText(t, detail.level)}</Badge>
            </div>
          }
          actions={<span className="tk-time">{t('最后更新')}: {fmtTime(detail.updated_at)}</span>}
        >
          <div className="tk-thread">
            {messages.length === 0 ? (
              <EmptyState message={t('暂无工单')} />
            ) : (
              messages.map((m) => (
                <div key={m.id} className={`tk-msg ${m.is_me ? 'tk-msg-me' : 'tk-msg-other'}`}>
                  <div className="tk-msg-head">
                    <span>{m.is_me ? t('我') : t('客服')}</span>
                    <span className="tk-msg-time">{fmtTime(m.created_at)}</span>
                  </div>
                  <div className="tk-msg-body">{m.message}</div>
                </div>
              ))
            )}
          </div>

          {closed && (
            <div className="tk-reply-actions">
              <Button variant="outline" onClick={confirmArchive} disabled={pendingAction !== null}>
                {t('删除工单')}
              </Button>
            </div>
          )}
          {!closed && (
            <div className="tk-reply-box">
              <Textarea
                placeholder={t('输入回复内容…')}
                value={replyText}
                disabled={pendingAction?.id === detail.id}
                onChange={(e) => setReplyText(e.target.value)}
                rows={3}
              />
              <div className="tk-reply-actions">
                <Button variant="outline" onClick={() => void mutateDetail('close')} disabled={pendingAction !== null}>
                  <X size={15} />
                  {t('关闭工单')}
                </Button>
                <Button onClick={() => void mutateDetail('reply')} disabled={pendingAction !== null}>
                  <Send size={15} />
                  {pendingAction?.id === detail.id && pendingAction.kind === 'reply' ? t('发送中...') : t('发送回复')}
                </Button>
              </div>
            </div>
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
        subtitle={t('提交工单，联系客服解决问题')}
      />

      {error && <div className="error-message">{error}</div>}
      {detailError && <div className="error-message" role="alert">{detailError}</div>}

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
        title={`${admin ? t('全部工单') : t('我的工单')} (${total})`}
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
            <FilterDisclosure panelClassName="tk-filters" activeCount={[statusFilter, replyFilter].filter(Boolean).length}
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
                onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
                style={{ width: 120 }}
              >
                <option value="">{t('全部状态')}</option>
                <option value="0">{t('处理中')}</option>
                <option value="1">{t('已关闭')}</option>
              </Select>
              <Select
                value={replyFilter}
                onChange={(e) => { setReplyFilter(e.target.value); setPage(1); }}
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
          <div className="keys-load-error">
            <div className="error-message">
              {t('工单列表加载失败：')}
              {listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error)}
            </div>
            <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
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
                    {visibleKeySet.has('subject') && (<td><strong>{tk.subject}</strong></td>)}
                    {visibleKeySet.has('priority') && (
                    <td><Badge tone={levelTone(tk.level)}>{levelText(t, tk.level)}</Badge></td>
                    )}
                    {visibleKeySet.has('status') && (<td>{statusBadge(t, tk.status)}</td>)}
                    {visibleKeySet.has('reply') && (<td>{replyBadge(t, tk.reply_status)}</td>)}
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
            sizes={SERVER_PAGE_SIZES}
            onSizeChange={setSize}
            onPageChange={setPage}
          />
        )}
      </Card>
    </div>
  );
}
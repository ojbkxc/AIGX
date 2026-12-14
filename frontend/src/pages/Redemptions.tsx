import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useQuotaRate } from '../lib/quotaRate';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, EmptyState, SkeletonTable } from '../components/ui';
import { Tooltip } from '../components/ui';
import { Columns3 } from 'lucide-react';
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

const LS_PSZ = tablePageSizeKey('redemptions');
const LS_TCOLS = tableColcfgKey('redemptions');
/** 兑换码表列声明（code/操作锁定） */
const RED_COL_DEFS: TableColumnDef[] = [
  { key: 'code', label: '兑换码', width: 260, locked: true },
  { key: 'name', label: '名称', width: 140 },
  { key: 'quota', label: '面额', align: 'right', width: 110 },
  { key: 'status', label: '状态', align: 'center', width: 90 },
  { key: 'used_by', label: '使用者', width: 140 },
  { key: 'created', label: '创建时间', width: 160 },
  { key: 'expires', label: '过期时间', width: 160 },
  { key: 'act', label: '操作', width: 100, locked: true },
];
import { asArray, fmtQuota } from '../lib/utils';
import { downloadText } from '../lib/format';
import type { RedemptionItem } from '../types';

interface GenForm {
  count: number;
  quota: number;
  name: string;
  expires_at: number;
  expires_at_local: string;
}

export default function Redemptions({ embedded = false }: { embedded?: boolean } = {}): JSX.Element {
  useQuotaRate();
  const queryClient = useQueryClient();
  const [archived, setArchived] = useState(false);
  const [exporting, setExporting] = useState(false);
  // 分页（服务端真分页）：公共 hook 统一承担越界钳位 / size 变更回第 1 页。
  const { page, setPage, pageSize, size, setSize, total, setTotal, totalPages } = useServerPaging({
    key: LS_PSZ,
    sizes: SERVER_PAGE_SIZES,
    fallback: 20,
    resetDeps: [archived],
  });
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, RED_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, RED_COL_DEFS)), []);
  const appliedCols = useMemo(() => applyTableColumns(colState, RED_COL_DEFS), [colState]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = RED_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(RED_COL_DEFS.map((d) => [d.key, d.width])),
    lockedKeys: new Set(RED_COL_DEFS.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });
  const [error, setError] = useState('');
  const addToast = useToast();
  const { t } = useTranslation();

  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [showGen, setShowGen] = useState(false);
  const [genForm, setGenForm] = useState<GenForm>({ count: 10, quota: 100, name: '', expires_at: 0, expires_at_local: '' });
  const [generating, setGenerating] = useState(false);

  const openGen = () => {
    setGenForm({ count: 10, quota: 100, name: '', expires_at: 0, expires_at_local: '' });
    setShowGen(true);
  };

  // 兑换码列表（useQuery；page/size 进 queryKey，翻页/改档自动重取）
  const listQuery = useQuery({
    queryKey: ['redemptions', 'list', archived, page, size],
    queryFn: async (): Promise<{ items: RedemptionItem[]; total: number }> => {
      const res = await api.listRedemptions({ page: String(page), size: String(size), archived: String(archived) });
      return {
        items: asArray<RedemptionItem>(res?.data, '兑换码列表'),
        total: res?.total || 0,
      };
    },
  });
  const items = listQuery.data?.items ?? [];
  // total 由查询回带，同步进分页 hook（totalPages 依赖它做越界钳位）
  useEffect(() => {
    if (listQuery.data) setTotal(listQuery.data.total);
  }, [listQuery.data, setTotal]);
  const loading = listQuery.isPending;
  // 读取失败：写入页面级 error；恢复成功后清掉旧横幅（FE-17）
  useEffect(() => {
    if (listQuery.isError) {
      setError(listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error));
    } else {
      setError('');
    }
  }, [listQuery.isError, listQuery.error]);

  const handleGenerate = async () => {
    if (!Number.isInteger(genForm.count) || genForm.count < 1) {
      addToast(t('数量至少为 1'), 'error');
      return;
    }
    if (!Number.isInteger(genForm.quota) || genForm.quota < 1) {
      addToast(t('面额至少为 1'), 'error');
      return;
    }
    setGenerating(true);
    setError('');
    try {
      const res = await api.batchRedemptions(genForm as unknown as Record<string, unknown>);
      // 兼容两种后端返回形状：{ data: { data: [...] } } 与 { data: [...] }
      const raw = res?.data;
      const generated = (raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { data?: unknown }).data
        : raw);
      const generatedCount = Array.isArray(generated) ? generated.length : 0;
      addToast(`${t('成功生成')} ${generatedCount} ${t('个兑换码')}`);
      setShowGen(false);
      void listQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleArchive = () => {
    setConfirmState({
      title: t('归档已使用的兑换码'),
      message: t('归档会从当前列表隐藏所有已完成核销的兑换码，不影响额度，可在已归档列表中查看和导出。'),
      confirmText: t('确认归档'),
      onConfirm: async () => {
        const result = await api.archiveUsedRedemptions();
        if (!result.success || !result.data) throw new Error(t('兑换码归档失败，请重试。'));
        const { archived: count, failed } = result.data;
        void queryClient.invalidateQueries({ queryKey: ['redemptions', 'list'] });
        if (failed > 0) {
          addToast(t('已归档 {{count}} 条，{{failed}} 条未能归档，请重试。', { count, failed }), 'error');
        } else {
          addToast(count ? t('已归档 {{count}} 条兑换码', { count }) : t('没有待归档的兑换码'));
        }
      },
    });
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const response = await api.exportRedemptions(archived);
      if (!response.ok || !response.headers.get('content-type')?.includes('text/csv')) {
        throw new Error(t('兑换码导出失败，请重试。'));
      }
      downloadText(archived ? 'archived-redemptions.csv' : 'redemptions.csv', await response.text());
    } catch {
      addToast(t('兑换码导出失败，请重试。'), 'error');
    } finally {
      setExporting(false);
    }
  };

  const handleDelete = (id: string | number) => {
    setConfirmState({
      title: t('删除兑换码'),
      message: t('确定删除此兑换码？'),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.deleteRedemption(id);
          addToast(t('删除成功'));
          void listQuery.refetch();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  const fmtTime = (ts: number | undefined): string => {
    if (!ts || ts === 0) return t('永不过期');
    return new Date(ts * 1000).toLocaleString();
  };

  const copyToClipboard = (text: string) => {
    // navigator.clipboard 仅在安全上下文（HTTPS/localhost）可用；AIGX 常以
    // http://IP:9527 部署，需降级 execCommand 方案，否则复制静默失败。
    const fallbackCopy = (): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(() => {
        addToast(t('已复制到剪贴板'));
      }).catch(() => {
        if (!fallbackCopy()) addToast(t('复制失败，请手动选择复制'), 'error');
        else addToast(t('已复制到剪贴板'));
      });
    } else if (fallbackCopy()) {
      addToast(t('已复制到剪贴板'));
    } else {
      addToast(t('复制失败，请手动选择复制'), 'error');
    }
  };

  const statusBadge = (r: RedemptionItem): JSX.Element => {
    if (r.claim_state === 'pending') return <span className="badge badge-warning">{t('核销处理中')}</span>;
    const expired = r.status === 1
      && !!r.expires_at && r.expires_at > 0
      && r.expires_at < Date.now() / 1000;
    const text =
      r.status === 1
        ? expired
          ? t('已过期')
          : t('未使用')
        : r.status === 2
          ? t('已使用')
          : t('已禁用');
    // 未使用但已过期 → warning 色；未过期沿用 success
    const tone = r.status === 1 ? (expired ? 'warning' : 'success') : r.status === 2 ? 'neutral' : 'danger';
    return (
      <span className={`badge badge-${tone}`}>{text}</span>
    );
  };

  return (
    <div>
      <PageHeader
        hidden={embedded}
        title={t('兑换码管理')}
        subtitle={t('批量生成、管理与兑换充值码')}
      />

      {error && <div className="error-message">{error}</div>}

      <Card className="" bodyClassName="">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <Button onClick={() => (showGen ? setShowGen(false) : openGen())}>
            {showGen ? t('取消') : t('批量生成兑换码')}
          </Button>
          <Button variant="outline" onClick={handleArchive} disabled={archived}>{t('归档已使用的兑换码')}</Button>
          <Button variant="outline" onClick={() => void handleExport()} disabled={exporting || loading || !!error}>
            {exporting ? t('导出中…') : t('导出 CSV')}
          </Button>
        </div>
        <p className="form-hint">{t('CSV 导出当前视图的全部记录，仅包含兑换码尾号，不含可使用的兑换明码。')}</p>
      </Card>

      {showGen && (
        <Card title={t('生成兑换码')} className="" bodyClassName="">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 16, maxWidth: 800 }}>
            <div className="form-group">
              <label>{t('数量')}</label>
              <input className="form-input" type="number" min="1" value={genForm.count}
                onChange={(e) => setGenForm({ ...genForm, count: Number(e.target.value) })} />
            </div>
            <div className="form-group">
              <label>{t('面额（配额）')}</label>
              <input className="form-input" type="number" min="1" value={genForm.quota}
                onChange={(e) => setGenForm({ ...genForm, quota: Number(e.target.value) })} />
              <span className="form-hint">{t('单位：额度')}</span>
            </div>
            <div className="form-group">
              <label>{t('名称（备注）')}</label>
              <input className="form-input" value={genForm.name}
                onChange={(e) => setGenForm({ ...genForm, name: e.target.value })} placeholder={t('可选')} />
            </div>
            <div className="form-group">
              <label>{t('过期时间')}</label>
              <input className="form-input" type="datetime-local"
                value={genForm.expires_at_local}
                onChange={(e) => {
                  const ts = e.target.value ? Math.floor(new Date(e.target.value).getTime() / 1000) : 0;
                  setGenForm({ ...genForm, expires_at: ts, expires_at_local: e.target.value });
                }} />
              <span className="form-hint">{t('留空 = 永不过期')}</span>
            </div>
          </div>
          <div style={{ marginTop: 16 }}>
            <Button onClick={handleGenerate} disabled={generating}>
              {generating ? t('生成中...') : `${t('生成')} ${genForm.count} ${t('个兑换码')}`}
            </Button>
          </div>
        </Card>
      )}

      <Card
        title={`${archived ? t('已归档兑换码') : t('兑换码列表')} (${total})`}
        actions={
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
                defs={RED_COL_DEFS}
                items={colState.items}
                onChange={commitCols}
                onReset={resetCols}
                anchorRef={colPanelRef}
              />
            )}
          </div>
        }
      >
        <div role="group" aria-label={t('兑换码视图')} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          <Button size="sm" variant={archived ? 'outline' : 'primary'} aria-pressed={!archived} onClick={() => setArchived(false)}>
            {t('当前列表')}
          </Button>
          <Button size="sm" variant={archived ? 'primary' : 'outline'} aria-pressed={archived} onClick={() => setArchived(true)}>
            {t('已归档')}
          </Button>
        </div>
        {loading ? (
          <SkeletonTable columns={8} rows={6} />
        ) : items.length === 0 ? (
          <EmptyState message={archived ? t('暂无已归档兑换码') : t('暂无兑换码')} />
        ) : (
          <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table">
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
                        {t(RED_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)}
                        {c.key !== 'code' && c.key !== 'act' && (
                          <span className="as-col-grip" title={t('拖动调整列宽 · 双击还原')} {...grip} />
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id}>
                    {visibleKeySet.has('code') && (
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <code className="key-value" style={{ maxWidth: 200 }}>{r.code || (r.code_suffix ? `••••${r.code_suffix}` : '—')}</code>
                        {r.code && (
                          <button className="btn btn-outline btn-sm" onClick={() => copyToClipboard(r.code as string)}>{t('复制')}</button>
                        )}
                      </div>
                    </td>
                    )}
                    {visibleKeySet.has('name') && (
                    <td>{r.name || '—'}</td>
                    )}
                    {visibleKeySet.has('quota') && (
                    <td>{fmtQuota(r.quota)}</td>
                    )}
                    {visibleKeySet.has('status') && (
                    <td>{statusBadge(r)}</td>
                    )}
                    {visibleKeySet.has('used_by') && (
                    <td style={{ overflowWrap: 'anywhere' }}>{r.used_by_email || (r.used_by ? t('邮箱不可用') : '—')}</td>
                    )}
                    {visibleKeySet.has('created') && (
                    <td>{r.created_at ? new Date(r.created_at > 1e12 ? r.created_at : r.created_at * 1000).toLocaleString() : '—'}</td>
                    )}
                    {visibleKeySet.has('expires') && (
                    <td>{fmtTime(r.expires_at)}</td>
                    )}
                    {visibleKeySet.has('act') && (
                    <td>
                      {r.status === 1 && (
                        <button className="btn btn-outline btn-sm" style={{ color: 'var(--danger-color)' }} onClick={() => handleDelete(r.id)}>{t('删除')}</button>
                      )}
                    </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <TablePaginationFooter
          total={total}
          page={page}
          totalPages={totalPages}
          size={pageSize}
          sizes={SERVER_PAGE_SIZES}
          onSizeChange={setSize}
          onPageChange={setPage}
        />

        <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
      </Card>
    </div>
  );
}

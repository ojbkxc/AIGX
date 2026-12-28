/**
 * RuntimeLogsPanel — 运行日志（事件日志）面板。
 *
 * 对照 Agent2API v3.7.4 `logs-panel.tsx` / `logs-toolbar.tsx` / `logs-list.tsx`：
 * 视图分段（重要/全部/调试）+ 级别/分类/关键词筛选 + 错误/警告/调试计数徽标
 * + 分组列表 + 详情弹窗（事件详情/原始记录）+ 导出 JSONL + 清空。
 *
 * 数据源：`GET /api/logs/runtime`（环形缓冲快照，管理员专属），`since_id`
 * 未读水位做轮询增量刷新。全部读数来自真实后端，无硬编码数据。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Eraser, RefreshCw, Search } from 'lucide-react';
import { api } from '../api';
import { buildQuery } from '../api/client';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { useToast } from '../components/Toast';
import { Button, Card, EmptyState, Loading, Modal } from '../components/ui';
import { formatDateTime } from '../lib/format';

/** 运行日志条目（后端 RuntimeLogEntry） */
export interface RuntimeLogEntry {
  id: number;
  ts: number;
  level: string;
  category: string;
  message: string;
  data?: Record<string, unknown> | null;
}

/** 视图档位（对齐 A2A logs-toolbar VIEW_OPTIONS） */
export type RuntimeLogView = 'important' | 'all' | 'debug';

const VIEW_OPTIONS: Array<[RuntimeLogView, string]> = [
  ['important', '重要事件'],
  ['all', '全部事件'],
  ['debug', '调试详情'],
];

const LEVEL_OPTIONS: Array<[string, string]> = [
  ['', '全部级别'],
  ['error', '仅错误'],
  ['warn', '警告及以上'],
  ['info', '信息及以上'],
];

/** 级别 → 展示标签（debug/trace 归入调试） */
function levelLabel(t: (s: string) => string, level: string): string {
  if (level === 'error') return t('错误');
  if (level === 'warn') return t('警告');
  if (level === 'info') return t('信息');
  return t('调试');
}

/** 分组键：同一级别+分类+消息的连续条目折叠（对齐 A2A 折叠重复日志） */
function groupKey(entry: RuntimeLogEntry): string {
  return `${entry.level}|${entry.category}|${entry.message}`;
}

interface RuntimeLogGroup {
  id: string;
  entry: RuntimeLogEntry;
  entries: RuntimeLogEntry[];
  firstTs: number;
  lastTs: number;
  count: number;
}

function groupEntries(entries: RuntimeLogEntry[]): RuntimeLogGroup[] {
  const groups: RuntimeLogGroup[] = [];
  const index = new Map<string, RuntimeLogGroup>();
  // 后端已按时间倒序（最新在前）；分组保持倒序，组内也倒序。
  for (const entry of entries) {
    const key = groupKey(entry);
    const existing = index.get(key);
    if (existing) {
      existing.entries.unshift(entry);
      existing.count += 1;
      existing.firstTs = entry.ts;
    } else {
      const group: RuntimeLogGroup = {
        id: `${entry.id}`,
        entry,
        entries: [entry],
        firstTs: entry.ts,
        lastTs: entry.ts,
        count: 1,
      };
      index.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}

/** 触发浏览器下载（与 Logs.tsx 同款延迟释放） */
function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type RuntimeLogFilterInput = {
  view: RuntimeLogView;
  level: string;
  category: string;
  keyword: string;
  untilId?: number;
};

/**
 * 当前面板筛选 → 后端导出/清空查询参数（后端 `RuntimeLogFilter` 按同口径过滤）。
 * `view` 与 `level` 一起传：面板列表过滤也是两者叠加，保证「界面上筛出的就是导出/清掉的」。
 */
export function buildRuntimeLogFilterQuery(f: RuntimeLogFilterInput): {
  view: string;
  level?: string;
  category?: string;
  keyword?: string;
  until_id?: number;
} {
  const category = f.category.trim();
  const keyword = f.keyword.trim();
  return {
    view: f.view,
    level: f.level || undefined,
    category: category || undefined,
    keyword: keyword || undefined,
    until_id: f.untilId && f.untilId > 0 ? f.untilId : undefined,
  };
}

/** 是否带收窄筛选（决定全清时是否必须显式传 `all=1`）。 */
export function hasActiveRuntimeLogFilter(
  f: Pick<RuntimeLogFilterInput, 'view' | 'level' | 'category' | 'keyword'>,
): boolean {
  return f.view !== 'all' || f.level !== '' || f.category.trim() !== '' || f.keyword.trim() !== '';
}

export const RuntimeLogsPanel = memo(function RuntimeLogsPanel(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const addToast = useToast();

  const [entries, setEntries] = useState<RuntimeLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [view, setView] = useState<RuntimeLogView>('important');
  const [level, setLevel] = useState('');
  const [category, setCategory] = useState('');
  const [keyword, setKeyword] = useState('');
  const [detail, setDetail] = useState<RuntimeLogGroup | null>(null);
  const [busy, setBusy] = useState<'export' | 'clear' | null>(null);

  // 未读水位：轮询只拉增量，避免每拍全量传输。
  const sinceIdRef = useRef(0);
  const seqRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const maxEntriesRef = useRef(0);

  const load = useCallback(async (silent = false): Promise<void> => {
    const seq = ++seqRef.current;
    if (!silent) setLoading(true);
    try {
      // 拉全量快照（缓冲上限 500 条），level/category/keyword 过滤都在本地做，
      // 保证顶部错误/警告计数徽标统计的是完整快照而不是当前筛选后的子集。
      const res = await api.listRuntimeLogs(
        { since_id: sinceIdRef.current || undefined },
      );
      if (seq !== seqRef.current) return;
      const data = res?.data;
      if (!res?.success || !data || !Array.isArray(data.entries)) {
        if (!silent) setError(res?.error?.message || t('运行日志加载失败'));
        return;
      }
      setError('');
      if (Number(data.maxEntries) > 0) maxEntriesRef.current = Number(data.maxEntries);
      // 水位推进到最新 id，下一拍只拉增量。
      sinceIdRef.current = Number(data.latestId) || sinceIdRef.current;
      // 全量拉取时补全历史（水位为 0 的首轮），增量拉取时拼接新条目。
      const fresh = data.entries as RuntimeLogEntry[];
      setEntries((prev) => {
        if (silent && prev.length > 0) {
          // 增量：新条目在前，去重后保留最新 maxEntries 条（与后端环形上限一致）。
          const seen = new Set(prev.map((e) => e.id));
          const merged = [...fresh.filter((e) => !seen.has(e.id)), ...prev];
          return merged.slice(0, maxEntriesRef.current || 500);
        }
        return fresh;
      });
    } catch (err) {
      if (seq !== seqRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [t]);

  // 首屏全量加载 + 轮询增量刷新（每 5s，页面不可见时跳过）。
  useEffect(() => {
    void load(false);
    const poll = async (): Promise<void> => {
      if (document.hidden) return;
      await load(true);
    };
    pollTimerRef.current = window.setInterval(() => { void poll(); }, 5000);
    return () => {
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
    };
  }, [load]);

  const counts = useMemo(() => {
    const byLevel: Record<string, number> = {};
    for (const e of entries) byLevel[e.level] = (byLevel[e.level] || 0) + 1;
    return byLevel;
  }, [entries]);

  const errorCount = counts.error || 0;
  const warnCount = counts.warn || 0;
  const debugCount = counts.debug || 0;
  const errActive = view !== 'debug' && level === 'error';
  const warnActive = view !== 'debug' && level === 'warn';

  /** 视图 + 级别 + 分类 + 关键词的最终过滤（重要=非 debug 级别，调试=仅 debug/trace） */
  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return entries.filter((e) => {
      if (view === 'debug') {
        if (e.level !== 'debug' && e.level !== 'trace') return false;
      } else if (view === 'important') {
        if (e.level === 'debug' || e.level === 'trace') return false;
      }
      if (level) {
        if (level === 'error' && e.level !== 'error') return false;
        if (level === 'warn' && e.level !== 'warn' && e.level !== 'error') return false;
        if (level === 'info' && !['info', 'warn', 'error'].includes(e.level)) return false;
      }
      if (category && !e.category.toLowerCase().includes(category.trim().toLowerCase())) return false;
      if (kw) {
        const hay = `${e.message} ${e.category} ${e.level}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [entries, view, level, category, keyword]);

  const groups = useMemo(() => groupEntries(filtered), [filtered]);

  const doExport = async (): Promise<void> => {
    if (busy !== null) return;
    setBusy('export');
    try {
      const qs = buildQuery(buildRuntimeLogFilterQuery({ view, level, category, keyword, untilId: sinceIdRef.current }));
      const res = await fetch(`/api/logs/runtime/export${qs ? `?${qs}` : ''}`, { headers: authHeaders() });
      if (res.status === 401) { handleUnauthorized(); return; }
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || errData?.message || `${t('导出失败')} (${res.status})`);
      }
      const blob = await res.blob();
      triggerDownload(blob, 'runtime_logs.jsonl');
      addToast(t('导出成功'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  const doClear = (): void => {
    if (busy !== null) return;
    setBusy('clear');
    const base = buildRuntimeLogFilterQuery({ view, level, category, keyword, untilId: sinceIdRef.current });
    const params = {
      ...base,
      all: hasActiveRuntimeLogFilter({ view, level, category, keyword }) ? undefined : '1',
    };
    api.clearRuntimeLogs(params)
      .then((res) => {
        sinceIdRef.current = 0;
        addToast(`${t('已清空')} ${res?.data?.removed ?? 0} ${t('条')}`);
        void load(false);
      })
      .catch((err: unknown) => {
        addToast(err instanceof Error ? err.message : String(err), 'error');
      })
      .finally(() => setBusy(null));
  };

  const emptyText = loading
    ? t('正在加载运行日志…')
    : entries.length === 0
      ? t('暂无运行日志')
      : filtered.length === 0
        ? t('没有符合筛选条件的运行日志')
        : t('暂无运行日志');

  return (
    <div>
      <Card bodyClassName="">
        <div className="lg-toolbar">
          <div className="lg-toolbar-primary">
            <div className="ui-tabs" role="tablist" aria-label={t('运行日志视图')}>
              {VIEW_OPTIONS.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={view === value}
                  className={`ui-tab ${view === value ? 'active' : ''}`}
                  onClick={() => setView(value)}
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </div>
          <div className="lg-toolbar-secondary">
            <div className="lg-search">
              <Search size={13} className="lg-search-icon" />
              <input
                className="form-input"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={t('搜索消息、分类…')}
                aria-label={t('搜索运行日志')}
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load(false)}
              disabled={loading}
              style={{ gap: 6 }}
            >
              <RefreshCw size={13} /> {t('刷新')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void doExport()}
              disabled={busy !== null}
              style={{ gap: 6 }}
            >
              <Download size={13} /> {busy === 'export' ? t('导出中…') : t('导出 JSONL')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={doClear}
              disabled={busy !== null || filtered.length === 0}
              style={{ gap: 6 }}
            >
              <Eraser size={13} /> {busy === 'clear' ? t('清空中…') : t('清空')}
            </Button>
          </div>
        </div>
        <div className="lg-filters">
          <div className="lg-seg" role="group" aria-label={t('级别筛选')}>
            {LEVEL_OPTIONS.map(([value, label]) => (
              <button
                key={value || 'all'}
                type="button"
                aria-pressed={level === value}
                className={`lg-seg-btn${level === value ? ' active' : ''}`}
                onClick={() => setLevel(value)}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <div className="lg-search">
            <input
              className="form-input"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={t('按分类过滤（如 aigx::api）')}
              aria-label={t('分类')}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="badge badge-danger event-log-stat-badge tabular-nums"
              data-active={errActive ? 'true' : undefined}
              onClick={() => setLevel(errActive ? '' : 'error')}
            >
              {t('错误 {{n}}', { n: errorCount })}
            </button>
            <button
              type="button"
              className="badge badge-warning event-log-stat-badge tabular-nums"
              data-active={warnActive ? 'true' : undefined}
              onClick={() => setLevel(warnActive ? '' : 'warn')}
            >
              {t('警告 {{n}}', { n: warnCount })}
            </button>
            {view !== 'important' && (
              <button
                type="button"
                className="badge badge-neutral event-log-stat-badge tabular-nums"
                data-active={view === 'debug' ? 'true' : undefined}
                onClick={() => setView(view === 'debug' ? 'all' : 'debug')}
              >
                {t('调试 {{n}}', { n: debugCount })}
              </button>
            )}
          </div>
          <span className="lg-filters-count">{t('共 {{count}} 条', { count: entries.length })}</span>
        </div>
      </Card>

      <Card title={t('运行日志')}>
        {error && <div className="error-message">{error}</div>}
        {loading && entries.length === 0 ? (
          <Loading text={t('加载中')} />
        ) : groups.length === 0 ? (
          <EmptyState message={emptyText} />
        ) : (
          <div className="log-list event-log-list" id="runtime-log-list">
            <div className="event-log-head">
              <span className="event-log-col-time">{t('时间')}</span>
              <span className="event-log-col-level">{t('级别')}</span>
              <span className="event-log-col-source">{t('来源')}</span>
              <span className="event-log-col-message">{t('事件摘要')}</span>
              <span className="event-log-col-count">{t('次数')}</span>
              <span className="event-log-col-act">{t('操作')}</span>
            </div>
            {groups.map((group) => (
              <div
                key={group.id}
                className={`event-log-row is-clickable ${group.entry.level || 'info'}`}
                onClick={() => setDetail(group)}
              >
                <time className="event-log-time" dateTime={new Date(group.lastTs).toISOString()}
                  title={`${formatDateTime(group.firstTs, lang)} ~ ${formatDateTime(group.lastTs, lang)}`}>
                  {formatDateTime(group.lastTs, lang)}
                  {group.count > 1 ? <span>{formatDateTime(group.firstTs, lang)}~</span> : null}
                </time>
                <span className={`event-log-level ${group.entry.level || 'info'}`}>
                  {levelLabel(t, group.entry.level)}
                </span>
                <span className="event-log-source" title={group.entry.category}>{group.entry.category}</span>
                <div className="event-log-message">
                  <span className="event-log-summary" title={group.entry.message}>{group.entry.message || '—'}</span>
                </div>
                <span className={group.count > 1 ? 'event-log-count repeated' : 'event-log-count'}
                  title={t('原始记录 {{n}} 条', { n: group.count })}>
                  {group.count > 1 ? `×${group.count}` : '—'}
                </span>
                <Button variant="ghost" size="xs" onClick={() => setDetail(group)}>{t('详情')}</Button>
              </div>
            ))}
          </div>
        )}
      </Card>

      <RuntimeLogDetail group={detail} onClose={() => setDetail(null)} />
    </div>
  );
});

/** 运行日志详情弹窗（事件详情 / 原始记录两档，对齐 A2A LogDetail） */
export function RuntimeLogDetail({ group, onClose }: { group: RuntimeLogGroup | null; onClose: () => void }): JSX.Element | null {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [tab, setTab] = useState<'detail' | 'raw'>('detail');
  useEffect(() => setTab('detail'), [group?.id]);
  if (!group) return null;
  const entry = group.entry;

  const fields: Array<[string, string]> = [
    [t('级别'), levelLabel(t, entry.level)],
    [t('分类'), entry.category],
    [t('消息'), entry.message || '—'],
    [t('时间'), formatDateTime(entry.ts, lang)],
    [t('日志 ID'), String(entry.id)],
  ].filter((pair): pair is [string, string] => Boolean(pair[1]));

  return (
    <Modal open onClose={onClose} title={t('运行日志详情')} size="lg">
      <div className="ui-tabs" role="tablist" aria-label={t('运行日志详情视图')} style={{ marginBottom: 12 }}>
        <button type="button" role="tab" aria-selected={tab === 'detail'} className={`ui-tab ${tab === 'detail' ? 'active' : ''}`} onClick={() => setTab('detail')}>{t('事件详情')}</button>
        <button type="button" role="tab" aria-selected={tab === 'raw'} className={`ui-tab ${tab === 'raw' ? 'active' : ''}`} onClick={() => setTab('raw')}>{t('原始记录')}</button>
      </div>
      {tab === 'detail' ? (
        <>
          <div className="log-detail-meta">{t('原始记录 {{n}} 条', { n: group.count })}</div>
          <div className="log-detail-grid">
            {fields.map(([label, value]) => (
              <div key={label} className="log-detail-row">
                <span className="log-detail-label">{label}</span>
                <span className="log-detail-value">{value}</span>
              </div>
            ))}
          </div>
          {entry.data && Object.keys(entry.data).length > 0 && (
            <div className="log-detail-block">
              <div className="log-detail-label">{t('结构化字段')}</div>
              <pre className="log-detail-pre">{JSON.stringify(entry.data, null, 2)}</pre>
            </div>
          )}
          {group.count > 1 && (
            <div className="log-detail-block">
              <div className="log-detail-label">{t('发生时间')}</div>
              <div className="log-detail-occurrences">
                {group.entries.map((item) => (
                  <span key={item.id}>{formatDateTime(item.ts, lang)}</span>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="log-detail-block">
          <pre className="log-detail-pre">
            {group.entries.map((item) => JSON.stringify(item, null, 2)).join('\n\n')}
          </pre>
        </div>
      )}
      <div className="log-detail-footer">
        <Button variant="outline" onClick={onClose}>{t('关闭')}</Button>
      </div>
    </Modal>
  );
}

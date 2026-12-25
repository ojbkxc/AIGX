/**
 * 右侧「执行记录」：工具条 + 可滚动表格 + 底栏翻页 + 逐项明细弹窗
 * （对齐 A2A `ui-shared/maintenance-records.tsx`）。
 */
import { Loader2 } from 'lucide-react';
import Button from '../../components/ui/Button';
import Pagination from '../../components/ui/Pagination';
import type { MaintenanceDetailView, MaintenanceQueryParams, MaintenanceRunView } from '../../types/a2a';
import {
  duration, sourceLabel, stamp, taskLabel, type T,
} from './format';
import MaintenanceDetailDialog from './MaintenanceDetailDialog';
import { RowChevron, RunCounts, RunStatus } from './shared';

interface Props {
  t: T;
  compact: boolean;
  loading: boolean;
  busy: boolean;
  runs: MaintenanceRunView[];
  total: number;
  page: number;
  pages: number;
  query: MaintenanceQueryParams;
  search: string;
  onSearch(value: string): void;
  onQuery(patch: Partial<MaintenanceQueryParams>): void;
  onPage(delta: number): void;
  openId: string;
  onToggle(id: string): void;
  detail?: MaintenanceDetailView;
  detailLoading: boolean;
  detailError: string;
  onReloadDetail(): void;
  retentionDays: number;
  maxRecords: number;
  onRetry(runId: string, itemId?: string): void;
  onAccount?(accountId: string): void;
}

export default function MaintenanceRecords({
  t, compact, loading, busy, runs, total, page, pages, query, search,
  onSearch, onQuery, onPage, openId, onToggle, detail, detailLoading, detailError,
  onReloadDetail, retentionDays, maxRecords, onRetry, onAccount,
}: Props): JSX.Element {
  const filtered = Boolean(query.taskId || query.source || query.status || query.keyword);
  const resetFilters = (): void => {
    onSearch('');
    onQuery({ taskId: '', source: '', status: '', keyword: '' });
  };

  return (
    <div className="mm-card mm-records">
      <div className="mm-toolbar">
        <span className="mm-toolbar-title">
          {t('执行记录')}
          <span className="mm-toolbar-scope">
            · {query.taskId ? taskLabel(t, query.taskId) : t('全部维护项')}
          </span>
        </span>
        <select
          className="form-input mm-select"
          aria-label={t('执行结果')}
          value={query.status ?? ''}
          onChange={(event) => onQuery({ status: event.target.value })}
        >
          <option value="">{t('全部结果')}</option>
          <option value="failed">{t('有失败项')}</option>
          <option value="success">{t('无失败项')}</option>
        </select>
        <select
          className="form-input mm-select"
          aria-label={t('触发方式')}
          value={query.source ?? ''}
          onChange={(event) => onQuery({ source: event.target.value })}
        >
          <option value="">{t('全部触发方式')}</option>
          <option value="automatic">{t('自动触发')}</option>
          <option value="manual">{t('手动触发')}</option>
          <option value="passive">{t('客户端触发')}</option>
        </select>
        <input
          className="form-input mm-search"
          value={search}
          aria-label={t('搜索账号、提供商或插件')}
          placeholder={t('搜索账号、提供商或插件')}
          onChange={(event) => onSearch(event.target.value)}
        />
        {filtered ? (
          <Button variant="ghost" size="sm" onClick={resetFilters}>{t('重置筛选')}</Button>
        ) : null}
      </div>

      {compact ? (
        <div className="mm-history-cards">
          {runs.map((run) => (
            <div className="mm-run-card" key={run.id}>
              <div className="mm-run-card-heading">
                <strong>{taskLabel(t, run.taskId)}</strong>
                <RunStatus t={t} status={run.status} />
              </div>
              <p className="mm-muted">{stamp(run.startedAt)} · {sourceLabel(t, run.source)} · {duration(t, run.durationMs)}</p>
              <RunCounts t={t} run={run} />
              <button type="button" className="mm-link-btn" onClick={() => onToggle(run.id)}>{t('查看明细')}</button>
            </div>
          ))}
          {!runs.length ? (
            <div className="mm-empty-card">
              <span>{filtered ? t('没有符合筛选条件的维护记录') : t('暂无维护记录，首次执行后会自动保存')}</span>
              {filtered ? (
                <div className="mm-empty-actions">
                  <Button variant="outline" size="sm" onClick={resetFilters}>{t('重置筛选')}</Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mm-table-wrap mm-scroll">
          <table id="maintenance-history-table" className="mm-table mm-history-table">
            <colgroup>
              <col className="mt-col-time" />
              <col className="mt-col-task" />
              <col className="mt-col-trigger" />
              <col className="mt-col-status" />
              <col className="mt-col-summary" />
              <col className="mt-col-duration" />
              <col className="mt-col-action" />
            </colgroup>
            <thead>
              <tr>
                <th>{t('执行时间')}</th>
                <th>{t('维护类型')}</th>
                <th>{t('触发方式')}</th>
                <th>{t('结果')}</th>
                <th>{t('执行汇总')}</th>
                <th>{t('耗时')}</th>
                <th>{t('操作')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td className="mm-num">{stamp(run.startedAt)}</td>
                  <td>
                    {taskLabel(t, run.taskId)}
                    {run.retryOf ? <span className="mm-retry-label">{t('失败重试')}</span> : null}
                  </td>
                  <td>{sourceLabel(t, run.source)}</td>
                  <td><RunStatus t={t} status={run.status} /></td>
                  <td><RunCounts t={t} run={run} /></td>
                  <td className="mm-num">{duration(t, run.durationMs)}</td>
                  <td>
                    <button type="button" className="mm-link-btn" onClick={() => onToggle(run.id)}>
                      {t('查看明细')}<RowChevron />
                    </button>
                  </td>
                </tr>
              ))}
              {!runs.length ? (
                <tr>
                  <td colSpan={7} className="mm-empty-cell">
                    <span>{filtered ? t('没有符合筛选条件的维护记录') : t('暂无维护记录，首次执行后会自动保存')}</span>
                    {filtered ? (
                      <div className="mm-empty-actions">
                        <Button variant="outline" size="sm" onClick={resetFilters}>{t('重置筛选')}</Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}

      <div className="mm-foot">
        <span className="mm-num">{t('共 {{n}} 次执行', { n: total })}</span>
        <span className="mm-foot-note">{t('维护记录保留 {{days}} 天，最多 {{count}} 次；仅保存结果，不保存密钥或令牌。', { days: retentionDays, count: maxRecords })}</span>
        {loading ? <Loader2 size={13} className="mm-spin mm-foot-spinner" /> : null}
        <span className="mm-push">
          {pages > 1 ? (
            <Pagination page={page} totalPages={pages} onChange={(next) => onPage(next - page)} />
          ) : null}
        </span>
      </div>

      {openId ? (
        <MaintenanceDetailDialog
          key={openId}
          t={t}
          compact={compact}
          detail={detail}
          loading={detailLoading}
          error={detailError}
          busy={busy}
          onReload={onReloadDetail}
          onClose={() => onToggle(openId)}
          onRetry={onRetry}
          onAccount={onAccount}
        />
      ) : null}
    </div>
  );
}

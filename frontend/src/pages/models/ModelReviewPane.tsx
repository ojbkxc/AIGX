/**
 * 模型审核视图（组 1 / 任务 #25）。
 *
 * 原「供应渠道 → 模型审核」并入 /model-manage 后的账号级模型审核视图：
 * - 数据：GET /api/plugins/account-catalog（组 2 冻结契约；可选 key_id / group 计算
 *   「对当前测试 Key 可用」）；
 * - 一行 = (账号, 上游模型 ID)：两账号同上游模型 ID 是两行，各自审核/可用；
 * - 四个状态互相独立：已审核 / 已发布 / 路由可用 / 对当前测试 Key 可用；
 * - 筛选：来源 / 供应商 / 账号 / 公开别名，全部落 URL（刷新与返回保留）；
 * - 旧链接 ?account=&model= 精确定位：参数重复/账号撤销/别名未发布/找不到都明确提示，
 *   不自动落到第一条；
 * - 审核操作复用既有 AccountCatalogEditor（审核/发布/下架/撤回/验收/刷新/同步）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Badge, Button, Drawer, EmptyState, SkeletonList } from '../../components/ui';
import { api } from '../../api';
import {
  CATALOG_STATE_TEXT,
  CUSTOMER_REASON_TEXT,
  SYNC_STATE_TEXT,
  getAccountCatalog,
  type AccountCatalogAccount,
  type AccountCatalogProjection,
} from '../../api/pluginAccountCatalog';
import { routeReasonText } from '../../api/pluginRouteNetwork';
import { AccountCatalogEditor, type Account as EditorAccount } from '../PluginAccountPreEnrollments';
import {
  aliasKeyOf,
  buildReviewIndex,
  filterReviewRows,
  hasActiveReviewFilter,
  parseReviewUrl,
  resolveReviewFocus,
  reviewFilterOptions,
  rowAliases,
  rowCustomerState,
  rowHasAlias,
  rowLineCounts,
  rowLines,
  summarizeReview,
  type ReviewRow,
} from './accountModelReview';
import ModelRegistryDirectory from './ModelRegistryDirectory';
import { modelRegistryTarget } from '../../api/modelRegistryDirectory';
import { registryAccountFromQuery, matchesRegistryTarget, registryWorkbenchHref } from '../../lib/registryCheckinNavigation';
import './ModelReviewPane.css';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; projection: AccountCatalogProjection }
  | { kind: 'unavailable' }
  | { kind: 'error'; status?: number; code?: string | null };

type TokenOption = { id: string; name: string; group: string };

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** 旧链接定位 → 明确提示（找不到/撤销/下架都不自动落到第一条）。t() 字面量留在本 .tsx 内以便 i18n 扫描。 */
function focusMessage(
  focus: ReturnType<typeof resolveReviewFocus>,
  t: (key: string) => string,
): string | null {
  switch (focus.kind) {
    case 'invalid': return t('链接参数无效或包含重复的账号/模型参数，无法定位指定的账号或模型。');
    case 'account-missing': return t('未找到链接指定的账号。');
    case 'account-revoked': return t('链接指定的账号已撤销，无法审核或发布。');
    case 'alias-missing': return t('此账号没有唯一匹配的已发布模型别名。');
    case 'alias-unpublished': return t('该公开别名尚未发布或已下架。');
    default: return null;
  }
}

export default function ModelReviewPane(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const urlState = useMemo(() => parseReviewUrl(params), [params]);
  const registryMode = ['registry_account', 'generation', 'tenant', 'catalog_account'].some(k => params.has(k));

  const keyId = params.get('key_id') ?? '';
  const group = params.get('group') ?? '';
  const customersRequested = keyId !== '' || group !== '';

  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const [tokens, setTokens] = useState<TokenOption[]>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [openKey, setOpenKey] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoad({ kind: 'loading' });
    getAccountCatalog(controller.signal, { keyId: keyId || undefined, group: group || undefined }).then(
      (projection) => { if (active) setLoad({ kind: 'ready', projection }); },
      (error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const status = statusOf(error);
        setLoad(status === 503 ? { kind: 'unavailable' } : { kind: 'error', status, code: codeOf(error) });
      },
    );
    return () => { active = false; controller.abort(); };
  }, [reload, keyId, group]);

  // 测试 Key / 分组候选（失败不影响主视图；无候选就只留「不选择」）。
  useEffect(() => {
    let active = true;
    api.listTokens(true).then(
      (res) => {
        if (!active) return;
        const rows = Array.isArray(res?.data) ? (res.data as unknown[]) : [];
        const out: TokenOption[] = [];
        for (const raw of rows) {
          if (typeof raw !== 'object' || raw === null) continue;
          const row = raw as Record<string, unknown>;
          if (typeof row.id !== 'string' || row.id.length === 0) continue;
          out.push({
            id: row.id,
            name: typeof row.name === 'string' && row.name ? row.name : row.id,
            group: typeof row.group === 'string' ? row.group : '',
          });
        }
        setTokens(out);
      },
      () => undefined,
    );
    api.listGroups().then(
      (res) => {
        if (!active) return;
        const rows = Array.isArray(res?.data) ? (res.data as unknown[]) : [];
        const out: string[] = [];
        for (const raw of rows) {
          if (typeof raw === 'object' && raw !== null && typeof (raw as { name?: unknown }).name === 'string') {
            out.push((raw as { name: string }).name);
          }
        }
        setGroups(out);
      },
      () => undefined,
    );
    return () => { active = false; };
  }, []);

  const registry = load.kind === 'ready' ? load.projection.registry_accounts : undefined;
  const scopedRow = useMemo(() => {
    if (!registryMode || !registry || params.has('fromProvider') || params.has('source') || params.has('alias') ||
      params.getAll('catalog_account').length > 1 || params.getAll('model').length > 1) return null;
    const target = registryAccountFromQuery(params);
    const row = target && registry.find(r => matchesRegistryTarget(modelRegistryTarget(r), target));
    if (!row || (params.has('catalog_account') && row.catalog_account_id !== params.get('catalog_account')) ||
      (params.has('model') && (!params.has('catalog_account') || !params.get('model') || params.get('model')!.length > 512))) return null;
    return row;
  }, [registryMode, registry, params]);
  const { filters, focus } = useMemo(() => {
    if (!registryMode) return urlState;
    const account = scopedRow?.catalog_account_id ?? null;
    return {
      filters: { source: '', provider: '', account: account ?? '', alias: '' },
      focus: { account, alias: params.get('model'), fromProvider: scopedRow?.provider_account_id ?? null, invalid: !scopedRow },
    };
  }, [params, scopedRow, registryMode, urlState]);

  const index = useMemo(() => (load.kind === 'ready' ? buildReviewIndex(load.projection) : null), [load]);
  const focusRes = useMemo(() => {
    if (!index) return null;
    if (!registryMode && registry && focus.fromProvider && !registry.some(r =>
      r.provider_account_id === focus.fromProvider && r.binding_state === 'linked' && r.catalog_account_id === focus.account)) {
      return { kind: 'invalid' as const };
    }
    return resolveReviewFocus(index, focus);
  }, [index, focus, registry, registryMode]);
  const options = useMemo(
    () => {
      if (!index) return { sources: [], providers: [], accounts: [] };
      return { ...reviewFilterOptions(index.rows), accounts: [...index.accounts.values()].map(a =>
        ({ value: a.account_id, label: a.account_label && a.provider_account_id && a.provider_account_id !== a.account_label ? `${a.account_label} · ${a.provider_account_id}` : a.account_label || a.provider_account_id || a.account_id })).sort((a,b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)) };
    },
    [index],
  );

  const visible = useMemo<ReviewRow[]>(() => {
    if (!index || !focusRes || (registryMode && !scopedRow?.catalog_account_id) || (focusRes.kind !== 'none' && focusRes.kind !== 'resolved')) return [];
    let list = filterReviewRows(index.rows, index, filters);
    if (focusRes.kind === 'resolved' && focusRes.alias !== null) {
      list = list.filter((row) => rowHasAlias(row, index, focusRes.alias as string));
    }
    return list;
  }, [index, focusRes, filters, registryMode, scopedRow]);

  const summary = useMemo(() => summarizeReview(visible), [visible]);

  const updateParams = useCallback((patch: Record<string, string | null>) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key); else next.set(key, value);
      }
      return next;
    }, { replace: true });
  }, [setParams]);

  const clearFilters = useCallback(() => {
    updateParams({ source: null, provider: null, account: null, model: null, fromProvider: null, alias: null, registry_account: null, generation: null, tenant: null, catalog_account: null });
  }, [updateParams]);

  // 旧链接定位到唯一一行时聚焦（不做部分匹配；命中多行时交给列表）。
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const focusedOnce = useRef('');
  useEffect(() => {
    if (!focusRes || focusRes.kind !== 'resolved' || !focusRes.focusedRowKey) return;
    const key = focusRes.focusedRowKey;
    if (focusedOnce.current === key) return;
    const el = rowRefs.current.get(key);
    if (!el) return;
    focusedOnce.current = key;
    el.focus();
  }, [focusRes, visible]);

  const openRow = useMemo(() => {
    if (!openKey || !index) return null;
    return visible.find((row) => row.key === openKey) ?? null;
  }, [openKey, index, visible]);

  const openAccount: AccountCatalogAccount | null = openRow && index
    ? index.accounts.get(openRow.accountId) ?? null : null;

  // 从账号页 / 路由页跳来：给一个回到对应账号的精准链接。
  const backToAccountHref = (() => {
    if (registryMode || focusRes?.kind !== 'resolved') return null;
    const linked = registry?.find(r => r.catalog_account_id === focusRes.account && r.binding_state === 'linked');
    if (linked) return registryWorkbenchHref(modelRegistryTarget(linked));
    if (registry !== undefined) return null;
    const providerAccount = focus.fromProvider ?? openAccount?.provider_account_id ?? null;
    const query = new URLSearchParams({ tab: 'provider-accounts', catalogAccount: focusRes.account });
    if (providerAccount) query.set('providerAccount', providerAccount);
    return `/channels?${query.toString()}`;
  })();

  const renderBadge = (on: boolean, onLabel: string, offLabel: string) => (
    <Badge tone={on ? 'success' : 'neutral'}>{on ? onLabel : offLabel}</Badge>
  );

  const focusText = focusRes && focusRes.kind !== 'resolved' ? focusMessage(focusRes, t) : null;
  const resolvedAlias = focusRes?.kind === 'resolved' ? focusRes.alias : null;
  const multiMatch = focusRes?.kind === 'resolved' && focusRes.alias !== null && focusRes.focusedRowKey === null;

  return (
    <section className="mr-pane" data-testid="model-review-pane" aria-label={t('模型审核')}>
      <p className="mr-intro">
        {t('审核账号的模型草稿与公开别名；发布后才会进入客户模型列表与路由。公开别名是客户调用名，上游模型 ID 是供应商实际接收名，来源是服务端标识的账号。已审核、已发布、路由可用、对当前测试 Key 可用是彼此独立的状态。')}
      </p>

      {/* 筛选条：来源 / 供应商 / 账号 / 公开别名（落 URL） */}
      {!registryMode && <div className="mr-filters" role="group" aria-label={t('按来源、供应商、账号与公开别名筛选')}>
        <label className="mr-filter">
          <span>{t('来源')}</span>
          <select
            aria-label={t('按来源筛选')}
            value={filters.source}
            onChange={(event) => updateParams({ source: event.target.value || null })}
          >
            <option value="">{t('全部来源')}</option>
            {options.sources.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <label className="mr-filter">
          <span>{t('供应商')}</span>
          <select
            aria-label={t('按供应商筛选')}
            value={filters.provider}
            onChange={(event) => updateParams({ provider: event.target.value || null })}
          >
            <option value="">{t('全部供应商')}</option>
            {options.providers.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <label className="mr-filter">
          <span>{t('账号')}</span>
          <select
            aria-label={t('按账号筛选')}
            value={filters.account}
            onChange={(event) => updateParams({ account: event.target.value || null, model: null, fromProvider: null })}
          >
            <option value="">{t('全部账号')}</option>
            {options.accounts.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <label className="mr-filter">
          <span>{t('公开别名')}</span>
          <input
            type="search"
            aria-label={t('按公开别名筛选')}
            placeholder={t('筛选公开别名')}
            value={filters.alias}
            onChange={(event) => updateParams({ alias: event.target.value || null })}
          />
        </label>
        <div className="mr-filter-actions">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setReload((n) => n + 1)}
            loading={load.kind === 'loading'}
          >
            {t('刷新')}
          </Button>
          {(hasActiveReviewFilter(filters) || focus.account !== null || focus.alias !== null) && (
            <Button variant="outline" size="sm" onClick={clearFilters}>{t('清除筛选')}</Button>
          )}
        </div>
      </div>}

      {/* 测试 Key / 分组：给了才计算「对当前测试 Key 可用」 */}
      <div className="mr-testkey" role="group" aria-label={t('测试 Key 可用性')}>
        <label className="mr-filter">
          <span>{t('测试 Key')}</span>
          <select
            aria-label={t('测试 Key')}
            value={keyId}
            onChange={(event) => updateParams({ key_id: event.target.value || null })}
          >
            <option value="">{t('不选择测试 Key')}</option>
            {tokens.map((tok) => (
              <option key={tok.id} value={tok.id}>
                {tok.name} · {tok.id}{tok.group ? ` · ${tok.group}` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="mr-filter">
          <span>{t('测试分组')}</span>
          <select
            aria-label={t('测试分组')}
            value={group}
            onChange={(event) => updateParams({ group: event.target.value || null })}
          >
            <option value="">{t('不选择测试分组')}</option>
            {groups.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <span className="mr-testkey-hint">
          {customersRequested
            ? t('「对当前测试 Key 可用」与客户列表/调用使用同一套价格上架、hidden、分组与 Key 白名单判据；它不等于路由可用。')
            : t('选择测试 Key 或分组后，会多出「对当前测试 Key 可用」一列；它与路由可用不是同一状态。')}
        </span>
      </div>

      {/* 定位结果/错误提示 */}
      {focusText && (
        <p role="alert" className="mr-focus-note" data-testid="model-review-focus-note">
          {focusText}
          <Button size="xs" variant="outline" onClick={clearFilters}>{t('查看全部')}</Button>
        </p>
      )}
      {focusRes?.kind === 'resolved' && resolvedAlias !== null && (
        <p role="status" className="mr-focus-note">
          {multiMatch
            ? t('公开别名「{{alias}}」匹配多行，请从下方列表选择。', { alias: resolvedAlias })
            : t('已定位公开别名：')}
          {!multiMatch && <code>{resolvedAlias}</code>}
          <Button size="xs" variant="outline" onClick={clearFilters}>{t('查看全部')}</Button>
        </p>
      )}
      {backToAccountHref && (
        <p className="mr-focus-note">
          <a className="underline" href={backToAccountHref}>{t('查看关联的账号')}</a>
          {focus.fromProvider === null && openAccount?.provider_account_id && (
            <span className="mr-muted"> · {t('来自账号页的精准跳转')}</span>
          )}
        </p>
      )}

      {/* 状态 */}
      {load.kind === 'loading' && <SkeletonList rows={4} />}
      {load.kind === 'unavailable' && (
        <p role="status" className="mr-empty">{t('当前部署未启用账号模型目录投影接口（503）。')}</p>
      )}
      {load.kind === 'error' && (
        <p role="alert" className="mr-empty">
          {load.status === 404
            ? (load.code === 'API key not found'
              ? t('测试 Key 不存在（HTTP 404），请重新选择测试 Key。')
              : t('当前后端尚未提供账号模型目录投影接口（/api/plugins/account-catalog）。'))
            : t('读取账号模型目录失败{{status}}。', { status: load.status ? `（HTTP ${load.status}）` : '' })}
          <Button size="xs" variant="outline" onClick={() => setReload((n) => n + 1)}>{t('重试')}</Button>
        </p>
      )}

      {load.kind === 'ready' && index && (
        <>
          {registry && ((!registryMode && focusRes?.kind === 'none' && !hasActiveReviewFilter(filters)) || scopedRow) &&
            <ModelRegistryDirectory key={params.toString()} rows={scopedRow ? [scopedRow] : registry}
              focused={!!scopedRow} reload={() => setReload(n => n + 1)} />}
          {registryMode && !focusText && resolvedAlias === null && <Button size="xs" variant="outline" onClick={clearFilters}>{t('查看全部')}</Button>}
          <div className="mr-summary" aria-label={t('审核汇总')}>
            <Badge tone="neutral">{t('共 {{count}} 行', { count: summary.total })}</Badge>
            <Badge tone="info">{t('已审核 {{count}}', { count: summary.audited })}</Badge>
            <Badge tone="success">{t('已发布 {{count}}', { count: summary.published })}</Badge>
            <Badge tone="warning">{t('路由可用 {{count}}', { count: summary.routeAvailable })}</Badge>
            <span className="mr-muted">{t('路由快照版本 {{version}}', { version: load.projection.route_version })}</span>
          </div>

          {focusRes?.kind === 'resolved' && focusRes.rows.length === 0 && index.accounts.has(focusRes.account) &&
            <AccountCatalogEditor key={focusRes.account} account={toEditorAccount(index.accounts.get(focusRes.account)!)}
              disabled={false} requestedAlias={null} onGone={() => setReload(n => n + 1)} />}
          {visible.length === 0 ? (
            <EmptyState
              message={t('当前筛选下没有账号模型行。')}
              action={hasActiveReviewFilter(filters) ? (
                <Button size="sm" variant="outline" onClick={clearFilters}>{t('清除筛选')}</Button>
              ) : undefined}
            />
          ) : (
            <div className="mr-table-wrap">
              <table className="mr-table" aria-label={t('账号模型审核')}>
                <thead>
                  <tr>
                    <th scope="col">{t('上游模型 ID')}</th>
                    <th scope="col">{t('来源')}</th>
                    <th scope="col">{t('供应商')}</th>
                    <th scope="col">{t('账号')}</th>
                    <th scope="col">{t('公开别名')}</th>
                    <th scope="col">{t('已审核')}</th>
                    <th scope="col">{t('已发布')}</th>
                    <th scope="col">{t('路由可用')}</th>
                    {customersRequested && <th scope="col">{t('对当前测试 Key 可用')}</th>}
                    <th scope="col">{t('可用线路')}</th>
                    <th scope="col">{t('排除原因')}</th>
                    <th scope="col"><span className="mr-sr-only">{t('操作')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => {
                    const lines = rowLines(row, index);
                    const counts = rowLineCounts(row, index);
                    const customer = customersRequested ? rowCustomerState(row, index) : null;
                    const focusedKey = focusRes?.kind === 'resolved' ? focusRes.focusedRowKey : null;
                    const reasons = new Set<string>();
                    if (!row.routeAvailable) reasons.add(routeReasonText(row.reasonCode));
                    for (const blocker of row.publicationBlockers) reasons.add(routeReasonText(blocker));
                    return (
                      <tr
                        key={row.key}
                        data-model-key={row.key}
                        className={focusedKey === row.key ? 'mr-row mr-row-focused' : 'mr-row'}
                        ref={(el) => {
                          if (el) rowRefs.current.set(row.key, el);
                          else rowRefs.current.delete(row.key);
                        }}
                        tabIndex={-1}
                      >
                        <td><code>{row.modelId}</code></td>
                        <td>
                          {row.sourceLabel}
                          {row.syncState !== 'manual' && (
                            <span className="mr-muted"> · {t(SYNC_STATE_TEXT[row.syncState])}</span>
                          )}
                        </td>
                        <td>{row.providerLabel}</td>
                        <td title={row.providerAccountId || row.accountId}>
                          {row.accountLabel}
                          {row.providerAccountId && row.providerAccountId !== row.accountLabel && <small className="mr-muted"> · <code>{row.providerAccountId}</code></small>}
                          {!row.providerAccountId && !index?.accounts.get(row.accountId)?.account_label && <small className="mr-muted"> · {t('账号预登记')}</small>}
                          {(row.accountStatus === 'revoked' || row.providerAccountStatus === 'revoked') && (
                            <Badge tone="warning">{t('账号已撤销')}</Badge>
                          )}
                        </td>
                        <td>
                          {rowAliases(row).length === 0
                            ? '—'
                            : rowAliases(row).map((alias) => (
                              <code key={aliasKeyOf(alias)} className="mr-alias">{alias}</code>
                            ))}
                        </td>
                        <td>{renderBadge(row.audited, t('已审核'), t('未审核'))}</td>
                        <td>{renderBadge(row.published, t('已发布'), t('未发布'))}</td>
                        <td>{renderBadge(row.routeAvailable, t('路由可用'), t('路由不可用'))}</td>
                        {customersRequested && (
                          <td>
                            {customer === null
                              ? '—'
                              : customer.available
                                ? <Badge tone="success">{t('对当前测试 Key 可用')}</Badge>
                                : (
                                  <Badge tone="neutral">
                                    {customer.reasonCode ? t(CUSTOMER_REASON_TEXT[customer.reasonCode]) : t('不可用')}
                                  </Badge>
                                )}
                          </td>
                        )}
                        <td>
                          {lines.length === 0 ? '—' : (
                            <span className="mr-lines">
                              {lines.map((line) => (
                                <span
                                  key={line.aliasKey}
                                  className={line.routeAvailable ? 'mr-line mr-line-ok' : 'mr-line mr-line-off'}
                                  title={line.routeAvailable ? t('路由可用') : t('路由不可用')}
                                >
                                  {line.alias}
                                </span>
                              ))}
                              <span className="mr-line-count">{counts.available}/{counts.total}</span>
                            </span>
                          )}
                        </td>
                        <td className="mr-reason">
                          {reasons.size === 0 ? '—' : [...reasons].join('、')}
                        </td>
                        <td>
                          <Button size="xs" variant="outline" onClick={() => setOpenKey(row.key)}>
                            {t('审核')}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {/* 审核抽屉：复用现有 AccountCatalogEditor（审核/发布/下架/撤回/验收/刷新/同步） */}
      <Drawer
        open={openRow !== null}
        onClose={() => { setOpenKey(null); setReload((n) => n + 1); }}
        title={openRow ? `${openRow.modelId} · ${openRow.accountLabel}` : undefined}
        subtitle={t('审核、发布与下架会影响该账号的模型进入客户列表与路由；普通渠道的拉取/白名单控件不会改动账号目录。')}
        size="lg"
      >
        {openRow && index && (
          <div className="mr-drawer" data-testid="model-review-drawer">
            <dl className="mr-detail">
              <div><dt>{t('上游模型 ID')}</dt><dd><code>{openRow.modelId}</code></dd></div>
              <div><dt>{t('来源')}</dt><dd>{openRow.sourceLabel}</dd></div>
              <div><dt>{t('供应商')}</dt><dd>{openRow.providerLabel}</dd></div>
              <div><dt>{t('账号')}</dt><dd>{openRow.accountLabel}{openRow.providerAccountId && openRow.providerAccountId !== openRow.accountLabel && <> · <code>{openRow.providerAccountId}</code></>}</dd></div>
              <div><dt>{t('账号预登记')} {'ID'}</dt><dd><code>{openRow.accountId}</code></dd></div>
              <div><dt>{t('已审核')}</dt><dd>{renderBadge(openRow.audited, t('已审核'), t('未审核'))}</dd></div>
              <div><dt>{t('已发布')}</dt><dd>{renderBadge(openRow.published, t('已发布'), t('未发布'))}</dd></div>
              <div><dt>{t('路由可用')}</dt><dd>{renderBadge(openRow.routeAvailable, t('路由可用'), t('路由不可用'))}</dd></div>
              <div><dt>{t('草稿状态')}</dt><dd>{t(CATALOG_STATE_TEXT[openRow.catalogState])}</dd></div>
            </dl>

            <section className="mr-lines-list" aria-label={t('公开别名与可用线路')}>
              <h4>{t('公开别名与可用线路')}</h4>
              {rowLines(openRow, index).length === 0 ? <p className="mr-muted">{t('尚未审核出公开别名。')}</p> : (
                <ul>
                  {rowLines(openRow, index).map((line) => (
                    <li key={line.aliasKey}>
                      <code>{line.alias}</code>
                      {line.conflict && <Badge tone="warning">{t('多来源同名别名')}</Badge>}
                      <ul>
                        {line.sources.map((source) => (
                          <li key={`${source.account_id}:${source.model_id}`}>
                            <code>{source.model_id}</code> · <code>{source.account_id}</code>
                            {' · '}
                            {source.route_available
                              ? t('可参与路由')
                              : routeReasonText(source.reason_code)}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {openRow.publicationBlockers.length > 0 && (
              <ul className="mr-blockers" aria-label={t('发布阻塞原因')}>
                {openRow.publicationBlockers.map((blocker) => (
                  <li key={blocker}>{routeReasonText(blocker)}</li>
                ))}
              </ul>
            )}

            <div className="mr-impact" role="note">
              <p>{t('发布影响：该账号已审核的模型与公开别名会进入路由候选与客户模型列表（仍受定价、上架、分组与 Key 白名单约束）。')}</p>
              <p>{t('下架影响：立即从路由候选与客户模型列表移除该账号的发布快照；已发布的公开别名可能断供。')}</p>
              <p>{t('测试/运行验收：只在隔离执行器或当前测试 Key 上验证，不会自动审核或发布；普通渠道测试通过不等于该账号链路可用。')}</p>
            </div>

            {openAccount && (
              <AccountCatalogEditor
                key={openRow.key}
                account={toEditorAccount(openAccount)}
                disabled={false}
                requestedAlias={null}
                initialOpen
                onGone={() => setReload((n) => n + 1)}
              />
            )}
          </div>
        )}
      </Drawer>
    </section>
  );
}

/** 投影里的账号对象 → 既有 AccountCatalogEditor 需要的 Account 形状（同源字段）。 */
function toEditorAccount(account: AccountCatalogAccount): EditorAccount {
  return {
    id: account.account_id,
    instance_id: account.instance_id,
    revision: account.account_revision === 2 ? 2 : 1,
    status: account.account_status,
    source_lock: account.source_lock,
    runtime_authorized: false,
  };
}

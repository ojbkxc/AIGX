import PluginIcon from '../components/plugins/PluginIcon';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import {
  A2A_FAMILY_DEFS,
  A2A_V374_BASELINE,
  A2A_V374_GAP_DOMAINS,
  A2A_V374_GAP_TOTAL,
  A2A_V374_P0_GAPS,
  FAMILY_VERDICT_LABEL_KEY,
  LIVE_VERDICT_TONE,
  aggregatePermissions,
  buildFamilyRows,
  countValues,
  liveResourceStateLabel,
  parseCatalog,
  parseCheckins,
  parseInstalls,
  parsePluginSources,
  parsePreEnrollments,
  parseProviderAccounts,
  parseRouteHistory,
  parseRouteNetwork,
  parseSourceLocks,
  parseTaskGrants,
  summarizeFamilyRows,
  summarizeRouteNetwork,
  type CatalogView,
  type CheckinsData,
  type FamilyRow,
  type InstallsData,
  type PreEnrollView,
  type ProviderAccountView,
  type RouteHistoryView,
  type RouteNetworkView,
  type SourcesData,
  type SourceLockView,
  type TaskGrantsView,
} from '../lib/a2aPluginSystem';
import {
  PLUGIN_PAGES,
  accountStatusLabel,
  blockerLabel,
  catalogStateLabel,
  checkinCapabilityReasonLabel,
  checkinCapabilityStateLabel,
  checkinOccurrenceLabel,
  checkinVerificationLabel,
  dispatchReasonLabel,
  installStateLabel,
  routeReasonLabel,
  syncErrorLabel,
  syncStateLabel,
} from '../lib/pluginStatus';
import './PluginSystemCompatibility.css';

const ENDPOINTS = {
  sources: '/api/plugins/sources',
  installs: '/api/plugins/installs',
  sourceLocks: '/api/plugins/package/source-locks',
  preEnrollments: '/api/plugins/accounts/pre-enrollments',
  catalog: (id: string) => `/api/plugins/accounts/pre-enrollments/${encodeURIComponent(id)}/catalog`,
  providerAccounts: '/api/plugins/provider-accounts',
  checkins: '/api/plugins/checkins',
  taskGrants: '/api/plugin-task-grants',
  routeNetwork: '/api/plugins/route-network',
  routeHistory: (id: string) => `/api/plugins/route-channels/${encodeURIComponent(id)}/history`,
} as const;

const MAX_CATALOG_ACCOUNTS = 32;
const MAX_ROUTE_HISTORIES = 16;
const MAX_DISPLAY_ROWS = 100;

type Loaded<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'disabled' }
  | { kind: 'not_integrated' }
  | { kind: 'deferred' }
  | { kind: 'error'; status?: number };

type Failure = Exclude<Loaded<never>, { kind: 'loading' } | { kind: 'ready' } | { kind: 'deferred' }>;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function fetchResource<T>(
  path: string,
  signal: AbortSignal,
  parse: (data: Record<string, unknown>) => T | null,
): Promise<Loaded<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'GET',
      headers: authHeaders(),
      signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (error) {
    if (signal.aborted) return { kind: 'error' };
    throw error;
  }
  if (response.status === 401) handleUnauthorized();
  if (response.status === 404) return { kind: 'not_integrated' };
  if (response.status === 503) return { kind: 'disabled' };
  if (!response.ok) return { kind: 'error', status: response.status };
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { kind: 'error', status: response.status };
  }
  const envelope = obj(payload);
  const data = obj(envelope?.data);
  if (envelope?.success !== true || !data) return { kind: 'error', status: response.status };
  const parsed = parse(data);
  return parsed === null ? { kind: 'error', status: response.status } : { kind: 'ready', value: parsed };
}

function summaryOfSubResources<T>(deps: Loaded<unknown>, states: Array<Loaded<T>>): Loaded<unknown> {
  if (deps.kind === 'loading') return { kind: 'loading' };
  if (deps.kind !== 'ready') return deps;
  if (states.length === 0) return { kind: 'ready', value: null };
  for (const state of states) {
    if (state.kind === 'disabled' || state.kind === 'not_integrated' || state.kind === 'error') return state;
  }
  return { kind: 'ready', value: null };
}

function LoadingLine({ label }: { label: string }): JSX.Element {
  return <p className="a2a-system-loading" role="status">{label}</p>;
}

function FailureNotice({ failure, path }: { failure: Failure; path: string }): JSX.Element {
  const { t } = useTranslation();
  if (failure.kind === 'disabled') {
    return (
      <p className="a2a-system-notice" role="status">
        <Badge tone="warning">{t('当前部署未启用')}</Badge>{' '}
        {t('该接口返回 503：当前部署未启用，不能视为空列表或已就绪。')} <code>{path}</code>
      </p>
    );
  }
  if (failure.kind === 'not_integrated') {
    return (
      <p className="a2a-system-notice" role="status">
        <Badge tone="neutral">{t('未接入')}</Badge>{' '}
        {t('后端尚未接入该接口（404），相关能力未验证。')} <code>{path}</code>
      </p>
    );
  }
  return (
    <p className="a2a-system-notice" role="alert">
      <Badge tone="danger">{t('读取失败')}</Badge>{' '}
      {failure.status ? t('读取失败（HTTP {{status}}）。', { status: failure.status }) : t('读取失败，请稍后重试。')}{' '}
      <code>{path}</code>
    </p>
  );
}

function StateBadge({ state }: { state: Loaded<unknown> }): JSX.Element {
  const { t } = useTranslation();
  if (state.kind === 'loading') return <Badge tone="neutral">{t('加载中…')}</Badge>;
  if (state.kind === 'deferred') return <Badge tone="neutral">{t('未逐项读取')}</Badge>;
  const tone = state.kind === 'ready' ? 'success'
    : state.kind === 'disabled' ? 'warning'
      : state.kind === 'not_integrated' ? 'neutral' : 'danger';
  return <Badge tone={tone}>{liveResourceStateLabel(state.kind, t)}</Badge>;
}

function EndpointRow({ testId, label, path, state, detail }: {
  testId: string;
  label: string;
  path: string;
  state: Loaded<unknown>;
  detail?: string;
}): JSX.Element {
  return (
    <li data-testid={testId}>
      <span>{label}</span>{' '}
      <code>{path}</code>{' '}
      <StateBadge state={state} />
      {state.kind === 'ready' && detail ? <> <span className="a2a-system-muted">{detail}</span></> : null}
    </li>
  );
}

function CappedList({ total, children }: { total: number; children: JSX.Element[] }): JSX.Element {
  const { t } = useTranslation();
  const shown = children.slice(0, MAX_DISPLAY_ROWS);
  return (
    <>
      {shown}
      {total > MAX_DISPLAY_ROWS && (
        <p className="a2a-system-muted" data-testid="system-list-truncated">
          {t('仅显示前 {{shown}} 项，共 {{total}} 项；截断不改变汇总计数。', {
            shown: MAX_DISPLAY_ROWS,
            total,
          })}
        </p>
      )}
    </>
  );
}

function Timing({ ms }: { ms: number }): JSX.Element {
  if (!ms) return <>—</>;
  return <span>{new Date(ms).toISOString()}</span>;
}

function SectionCard({ testId, children }: { testId: string; children: ReactNode }): JSX.Element {
  return (
    <div className="a2a-system-section" data-testid={testId}>
      <Card className="a2a-system-card">{children}</Card>
    </div>
  );
}

/* ─────────────────────────── 插件族阶段矩阵 ─────────────────────────── */

function FamilyMatrixSection({ rows, runnerAttached, runtimeAuthorized }: {
  rows: FamilyRow[];
  runnerAttached: boolean | null;
  runtimeAuthorized: boolean | null;
}): JSX.Element {
  const { t } = useTranslation();
  const summary = summarizeFamilyRows(rows);
  return (
    <SectionCard testId="system-family-matrix">
      <h2>{t('插件族 × 四态（实时后端数据）')}</h2>
      <p className="a2a-system-hint">
        {t('插件族来自 A2A v3.7.4 契约分类，不按包名白名单推断；阶段数字只来自后端实时响应。')}
      </p>
      <dl className="a2a-system-summary">
        <div data-testid="system-summary-total"><dt>{t('插件族')}</dt><dd>{summary.total}</dd></div>
        <div data-testid="system-summary-通过"><dt>{t('通过')}</dt><dd>{summary.passed}</dd></div>
        <div data-testid="system-summary-不适用"><dt>{t('不适用')}</dt><dd>{summary.notApplicable}</dd></div>
        <div data-testid="system-summary-未验证"><dt>{t('未验证')}</dt><dd>{summary.unverified}</dd></div>
        <div data-testid="system-summary-阻塞"><dt>{t('阻塞')}</dt><dd>{summary.blocked}</dd></div>
      </dl>
      <p className="a2a-system-hint" data-testid="system-runner-global">
        {t('全局运行器：')}
        {runnerAttached === null
          ? <Badge tone="neutral">{t('未读取')}</Badge>
          : runnerAttached && runtimeAuthorized
            ? <Badge tone="info">{t('运行器已接入 · 单版本运行健康仍需实测')}</Badge>
            : <Badge tone="warning">{t('运行器未就绪（不参与路由）')}</Badge>}
      </p>
      <div className="a2a-system-table-wrap">
        <table className="a2a-system-table">
          <thead>
            <tr>
              <th scope="col">{t('插件族')}</th>
              <th scope="col">{t('来源 / 目录')}</th>
              <th scope="col">{t('验证 / 签名')}</th>
              <th scope="col">{t('审核 / 安装')}</th>
              <th scope="col">{t('启用 / 运行')}</th>
              <th scope="col">{t('停用 / 升级回滚 / 卸载')}</th>
              <th scope="col">{t('四态与证据范围')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => {
              const c = row.counts;
              return (
                <tr key={row.key} data-testid={`system-family-${row.key}`}>
                  <th scope="row">{t(row.labelKey)}</th>
                  <td>
                    <div>{t('目录')}：{c.catalogEntries}</div>
                    <div>{t('仅发现')}：{c.discoveryPackages}</div>
                    <div>{t('版本')}：{c.catalogReleases}</div>
                  </td>
                  <td>
                    <div>{t('已核验')}：{c.verified}</div>
                    <div>{t('未签')}：{c.unsigned}</div>
                    <div>{t('异常')}：{c.signatureInvalid + c.digestOrLayoutInvalid}</div>
                    <div>{t('未检查')}：{c.verificationNotChecked}</div>
                  </td>
                  <td>
                    <div>{t('批准')}：{c.approvals}</div>
                    <div>{t('已安装版本')}：{c.installed}</div>
                    <div>{t('待启用')}：{c.approvedState}</div>
                  </td>
                  <td>
                    <div>{t('已启用')}：{c.enabled}</div>
                    <div>{t('运行健康未核验')}</div>
                  </td>
                  <td>
                    <div>{t('已停用')}：{c.disabled}</div>
                    <div>{t('多版本')}：{c.multiVersionInstalls}（{t('最多')} {c.maxVersions}）</div>
                    <div>{t('已卸载')}：{c.uninstalled}</div>
                  </td>
                  <td>
                    <span data-testid={`system-family-verdict-${row.key}`}>
                      <Badge tone={LIVE_VERDICT_TONE[row.verdict]}>{t(FAMILY_VERDICT_LABEL_KEY[row.verdict])}</Badge>
                    </span>
                    <div className="a2a-system-muted">{t(row.reasonKey)}</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="a2a-system-hint">
        {t('升级与回滚按安装记录中已存在的版本数量判断；单版本时无法验证升级/回滚。运行健康接口当前未暴露，所有「已启用」只代表配置状态。')}
      </p>
    </SectionCard>
  );
}

/* ─────────────────────────── 来源 / 目录 / 发现 ─────────────────────────── */

function SourcesSection({ sources, locks }: {
  sources: Loaded<SourcesData>;
  locks: Loaded<SourceLockView[]>;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <SectionCard testId="system-sources">
      <div className="a2a-system-card-head">
        <h2>{t('来源、目录与信任状态')}</h2>
        <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('来源、目录与信任密钥完全来自后端响应；官方/社区目录仅供发现，后端未声明可安装的条目不会被当作可安装。')}
      </p>
      {sources.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(sources.kind === 'disabled' || sources.kind === 'not_integrated' || sources.kind === 'error') && (
        <FailureNotice failure={sources} path={ENDPOINTS.sources} />
      )}
      {sources.kind === 'ready' && (
        <>
          <p className="a2a-system-hint">
            {t('来源配置：')}
            <Badge tone={sources.value.installApproved ? 'info' : 'neutral'}>
              {sources.value.installApproved ? t('安装已批准') : t('安装未自动批准')}
            </Badge>{' '}
            <Badge tone={sources.value.runtimeAuthorized ? 'info' : 'warning'}>
              {sources.value.runtimeAuthorized ? t('运行已授权') : t('运行未授权')}
            </Badge>
          </p>
          {sources.value.sources.length === 0 ? (
            <p>{t('尚未配置插件来源。')}</p>
          ) : (
            <ul className="a2a-system-list">
              {sources.value.sources.map(source => {
                const snapshot = source.snapshot;
                const entries = snapshot?.entries ?? [];
                const categoryCounts = countValues(entries.map(entry => entry.category));
                const discovery = snapshot?.upstreamDiscovery ?? null;
                const discoveryStatuses = countValues(discovery?.packages.map(pkg => pkg.status) ?? []);
                const discoveryFamilies = countValues(discovery?.packages.map(pkg => pkg.family) ?? []);
                return (
                  <li key={source.id} data-testid={`system-source-${source.id}`}>
                    <div className="a2a-system-row-main">
                      <strong>{source.id}</strong>
                      <code className="a2a-system-url">{source.url}</code>
                    </div>
                    <div className="a2a-system-badges">
                      <Badge tone="neutral">{t('修订 {{revision}}', { revision: source.revision })}</Badge>
                      <Badge tone="info">{t('信任密钥')}：{source.trustedKeys}</Badge>
                      <Badge tone="neutral">{t('签名格式')}：{source.signatureFormat}</Badge>
                      {snapshot
                        ? <Badge tone="info">{t('目录快照 v{{revision}}', { revision: snapshot.revision })}</Badge>
                        : <Badge tone="warning">{t('尚未拉取目录快照')}</Badge>}
                    </div>
                    {snapshot && (
                      <details className="a2a-system-details">
                        <summary>{t('目录与发现明细')}（{entries.length} / {discovery?.packages.length ?? 0}）</summary>
                        <dl className="a2a-system-meta">
                          <div><dt>{t('目录格式')}</dt><dd>v{snapshot.schemaVersion}</dd></div>
                          <div><dt>{t('来源修订')}</dt><dd>{snapshot.sourceRevision}</dd></div>
                          <div><dt>{t('抓取时间')}</dt><dd><Timing ms={snapshot.fetchedAtUtcMs} /></dd></div>
                          <div><dt>{t('省略条目')}</dt><dd>{snapshot.omittedEntries}</dd></div>
                          <div className="a2a-system-wide">
                            <dt>{t('目录 SHA-256')}</dt>
                            <dd><code className="a2a-system-hash">{snapshot.catalogSha256 || '—'}</code></dd>
                          </div>
                          <div className="a2a-system-wide">
                            <dt>{t('目录类别分布')}</dt>
                            <dd>
                              {Object.keys(categoryCounts).length === 0
                                ? '—'
                                : Object.entries(categoryCounts).map(([category, count]) => (
                                  <Badge key={category} tone="neutral">{category}：{count}</Badge>
                                ))}
                            </dd>
                          </div>
                          {discovery && (
                            <>
                              <div><dt>{t('上游发现类型')}</dt><dd><code>{discovery.feedKind}</code></dd></div>
                              <div><dt>{t('上游报告修订')}</dt><dd>{discovery.reportedRevision ?? '—'}</dd></div>
                              <div className="a2a-system-wide">
                                <dt>{t('发现状态分布')}</dt>
                                <dd>
                                  {Object.entries(discoveryStatuses).map(([status, count]) => (
                                    <Badge key={status} tone="neutral">{status}：{count}</Badge>
                                  ))}
                                </dd>
                              </div>
                              <div className="a2a-system-wide">
                                <dt>{t('发现家族分布')}</dt>
                                <dd>
                                  {Object.entries(discoveryFamilies).map(([family, count]) => (
                                    <Badge key={family} tone="neutral">{family}：{count}</Badge>
                                  ))}
                                </dd>
                              </div>
                            </>
                          )}
                        </dl>
                        {entries.length > 0 && (
                          <>
                            <h4>{t('目录条目（来自后端快照）')}</h4>
                            <ul className="a2a-system-sublist">
                              <CappedList total={entries.length}>
                                {entries.map(entry => (
                                  <li key={entry.id} data-testid={`system-catalog-entry-${entry.id}`}>
                                    <PluginIcon pluginId={entry.id} family={entry.category} size={18} />{' '}
                                    <code>{entry.id}</code> · {entry.category} · {t('版本')} {entry.releases.length}
                                    {' '}
                                    <Badge tone={entry.enabled ? 'info' : 'neutral'}>
                                      {entry.enabled ? t('启用') : t('停用')}
                                    </Badge>
                                  </li>
                                ))}
                              </CappedList>
                            </ul>
                          </>
                        )}
                        {discovery && discovery.packages.length > 0 && (
                          <>
                            <h4>{t('上游发现条目（仅目录声明，不可安装）')}</h4>
                            <ul className="a2a-system-sublist">
                              <CappedList total={discovery.packages.length}>
                                {discovery.packages.map(pkg => (
                                  <li key={pkg.id} data-testid={`system-discovery-${pkg.id}`}>
                                    <PluginIcon pluginId={pkg.id} family={pkg.family} size={18} />{' '}
                                    <code>{pkg.id}</code> · {pkg.family} · {pkg.status} · {t('版本')} {pkg.releases}
                                    {pkg.requireSigned === true && <> · {t('要求签名')}</>}
                                  </li>
                                ))}
                              </CappedList>
                            </ul>
                          </>
                        )}
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      <h3>{t('来源固定证据')}</h3>
      {locks.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(locks.kind === 'disabled' || locks.kind === 'not_integrated' || locks.kind === 'error') && (
        <FailureNotice failure={locks} path={ENDPOINTS.sourceLocks} />
      )}
      {locks.kind === 'ready' && (
        locks.value.length === 0
          ? <p>{t('尚未记录来源固定证据。')}</p>
          : <p>{t('已记录 {{count}} 条来源固定证据（离线证据，不是安装或运行授权）。', { count: locks.value.length })}</p>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 安装与生命周期 ─────────────────────────── */

function InstallsSection({ installs }: { installs: Loaded<InstallsData> }): JSX.Element {
  const { t } = useTranslation();
  return (
    <SectionCard testId="system-installs">
      <div className="a2a-system-card-head">
        <h2>{t('安装与生命周期（后端实时）')}</h2>
        <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('已批准安装（approved）不显示为已启用；运行器未授权时显示未就绪，不参与路由。升级/回滚只在存在多个版本时可验证。')}
      </p>
      {installs.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(installs.kind === 'disabled' || installs.kind === 'not_integrated' || installs.kind === 'error') && (
        <FailureNotice failure={installs} path={ENDPOINTS.installs} />
      )}
      {installs.kind === 'ready' && (
        <>
          {installs.value.installs.length === 0 ? (
            <p>{t('暂无插件安装记录。')}</p>
          ) : (
            <ul className="a2a-system-list">
              {installs.value.installs.map(install => {
                const multiVersion = install.versions.length > 1;
                return (
                  <li key={install.pluginId} data-testid={`system-install-${install.pluginId}`}>
                    <div className="a2a-system-row-main">
                      <PluginIcon pluginId={install.pluginId} size={20} />
                      <strong>{install.pluginId}</strong>
                      <Badge tone={install.state === 'approved' ? 'warning'
                        : install.state === 'enabled' ? 'info' : 'neutral'}>
                        <span data-testid={`system-install-state-${install.pluginId}`}>
                          {installStateLabel(install.state, installs.value.runtimeAuthorized, t)}
                        </span>
                      </Badge>
                      <Badge tone="neutral">{t('修订')} {install.revision}</Badge>
                      {install.activeVersion && (
                        <Badge tone="info">{t('活动版本')}：{install.activeVersion}</Badge>
                      )}
                      {multiVersion
                        ? <Badge tone="info">{t('多版本可用（可验证升级/回滚）')}</Badge>
                        : <Badge tone="neutral">{t('仅单版本（升级/回滚无法验证）')}</Badge>}
                    </div>
                    {install.versions.length > 0 && (
                      <details className="a2a-system-details">
                        <summary>{t('版本、验证、权限与审批明细')}（{install.versions.length}）</summary>
                        <ul className="a2a-system-sublist">
                          {install.versions.map(version => (
                            <li key={version.version}>
                              <code>{version.version}</code> · {version.category || '—'} · {version.packageKind || '—'}
                              {' '}
                              <Badge tone={version.verificationState === 'verified' ? 'success'
                                : version.verificationState === 'unsigned' ? 'warning' : 'danger'}>
                                {t('验证')}：{version.verificationState || '—'}
                              </Badge>
                              <Badge tone={version.signatureState === 'verified' ? 'success' : 'neutral'}>
                                {t('签名')}：{version.signatureState || '—'}
                              </Badge>
                              <Badge tone={version.installed ? 'info' : 'neutral'}>
                                {version.installed ? t('已落盘') : t('未落盘')}
                              </Badge>
                              <Badge tone={version.approved ? 'info' : 'warning'}>
                                {version.approved
                                  ? t('已审批（修订 {{revision}}）', { revision: version.approvalRevision ?? 0 })
                                  : t('无审批记录')}
                              </Badge>
                              {version.permissions && (
                                <div className="a2a-system-muted">
                                  {t('权限')}：requires {version.permissions.requires.length}
                                  {' · '}origins {version.permissions.origins.length}
                                  {' · '}helpers {version.permissions.helpers.length}
                                  {version.permissions.memoryMib !== null && <> · memory {version.permissions.memoryMib} MiB</>}
                                  {version.permissions.concurrency !== null && <> · concurrency {version.permissions.concurrency}</>}
                                </div>
                              )}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 账号 ─────────────────────────── */

function AccountsSection({ accounts, preEnrollments }: {
  accounts: Loaded<ProviderAccountView[]>;
  preEnrollments: Loaded<PreEnrollView[]>;
}): JSX.Element {
  const { t } = useTranslation();
  const statusCounts = accounts.kind === 'ready' ? countValues(accounts.value.map(row => row.status)) : {};
  const preCounts = preEnrollments.kind === 'ready'
    ? countValues(preEnrollments.value.map(row => row.status)) : {};
  return (
    <SectionCard testId="system-accounts">
      <div className="a2a-system-card-head">
        <h2>{t('账号登录、续期、撤销与预登记')}</h2>
        <Link to={PLUGIN_PAGES.accounts}>{t('前往账号')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('账号状态、凭据是否可用与派发资格完全来自后端；provider 列表不按包名推断。')}
      </p>
      {accounts.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(accounts.kind === 'disabled' || accounts.kind === 'not_integrated' || accounts.kind === 'error') && (
        <FailureNotice failure={accounts} path={ENDPOINTS.providerAccounts} />
      )}
      {accounts.kind === 'ready' && (
        <>
          <div className="a2a-system-badges">
            {Object.entries(statusCounts).length === 0
              ? <span className="a2a-system-muted">{t('尚无供应账号。')}</span>
              : Object.entries(statusCounts).map(([status, count]) => (
                <Badge key={status} tone={status === 'active' ? 'success' : status === 'revoked' ? 'danger' : 'warning'}>
                  {accountStatusLabel(status, t)}：{count}
                </Badge>
              ))}
          </div>
          {accounts.value.length > 0 && (
            <ul className="a2a-system-list">
              {accounts.value.map(account => (
                <li key={account.id} data-testid={`system-account-${account.id}`}>
                  <div className="a2a-system-row-main">
                    {account.provider && <PluginIcon pluginId={account.provider} size={20} />}
                    <strong>{account.provider || '—'}</strong>
                    <code>{account.id}</code>
                    <Badge tone={account.status === 'active' ? 'success'
                      : account.status === 'revoked' ? 'danger' : 'warning'}>
                      {accountStatusLabel(account.status, t)}
                    </Badge>
                    {account.dispatch && (
                      <Badge tone={account.dispatch.eligible ? 'success' : 'warning'}>
                        {dispatchReasonLabel(account.dispatch.reason, t)}
                      </Badge>
                    )}
                    {account.credential && (
                      <Badge tone={account.credential.present ? 'info' : 'warning'}>
                        {account.credential.present ? t('凭据已保存') : t('缺少凭据')}
                      </Badge>
                    )}
                    {account.loginSession && (
                      <Badge tone="neutral">
                        {t('登录会话')}：{account.loginSession.kind} / {account.loginSession.phase}
                      </Badge>
                    )}
                  </div>
                  <div className="a2a-system-muted">
                    {t('渠道')}：<code>{account.channelId || '—'}</code> · {t('租户')}：<code>{account.tenantId || '—'}</code>
                    {account.credential?.expiresAtMs
                      ? <> · {t('凭据到期')}：<Timing ms={account.credential.expiresAtMs} /></>
                      : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <h3>{t('账号预登记')}</h3>
      {preEnrollments.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(preEnrollments.kind === 'disabled' || preEnrollments.kind === 'not_integrated' || preEnrollments.kind === 'error') && (
        <FailureNotice failure={preEnrollments} path={ENDPOINTS.preEnrollments} />
      )}
      {preEnrollments.kind === 'ready' && (
        preEnrollments.value.length === 0
          ? <p>{t('尚无预登记账号。')}</p>
          : (
            <div className="a2a-system-badges" data-testid="system-pre-enrollments">
              {Object.entries(preCounts).map(([status, count]) => (
                <Badge key={status} tone={status === 'pre_enrolled' ? 'info' : 'neutral'}>
                  {status}：{count}
                </Badge>
              ))}
            </div>
          )
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 模型同步 / 审核 / 发布 ─────────────────────────── */

function ModelsSection({ preEnrollments, catalogs }: {
  preEnrollments: Loaded<PreEnrollView[]>;
  catalogs: Record<string, Loaded<CatalogView>>;
}): JSX.Element {
  const { t } = useTranslation();
  const active = preEnrollments.kind === 'ready'
    ? preEnrollments.value.filter(row => row.status !== 'revoked')
    : [];
  const readyCatalogs = active
    .map(row => catalogs[row.id])
    .filter((state): state is { kind: 'ready'; value: CatalogView } => state?.kind === 'ready');
  const publishedModels = readyCatalogs.flatMap(state => state.value.publishedModels);
  return (
    <SectionCard testId="system-models">
      <div className="a2a-system-card-head">
        <h2>{t('模型同步、审核与发布')}</h2>
        <Link to={PLUGIN_PAGES.preEnrollments}>{t('前往模型审核')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('目录状态、同步状态、审核与发布阻塞均来自后端；未发布模型不会出现在客户 API，草稿或同步过期不算可用。')}
      </p>
      {preEnrollments.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(preEnrollments.kind === 'disabled' || preEnrollments.kind === 'not_integrated' || preEnrollments.kind === 'error') && (
        <FailureNotice failure={preEnrollments} path={ENDPOINTS.preEnrollments} />
      )}
      {preEnrollments.kind === 'ready' && (
        <>
          <p className="a2a-system-hint">
            {t('已发布模型（客户可见）：')}
            {publishedModels.length === 0 ? t('无') : publishedModels.join(', ')}
          </p>
          {active.length === 0 ? (
            <p>{t('尚无未撤销的预登记账号，无法核对模型草稿。')}</p>
          ) : (
            <ul className="a2a-system-list">
              {active.map(account => {
                const state = catalogs[account.id];
                return (
                  <li key={account.id} data-testid={`system-catalog-${account.id}`}>
                    <div className="a2a-system-row-main">
                      {account.packageId && <PluginIcon pluginId={account.packageId} size={20} />}
                      <strong>{account.packageId || '—'}</strong>
                      <code>{account.id}</code>
                      {account.version && <span className="a2a-system-muted">{account.version}</span>}
                    </div>
                    {!state || state.kind === 'loading' ? <LoadingLine label={t('加载中…')} />
                      : state.kind === 'deferred' ? <p className="a2a-system-muted">{t('超出首屏读取上限，未逐项读取草稿。')}</p>
                        : state.kind === 'ready' ? (
                          <>
                            <div className="a2a-system-badges">
                              <Badge tone={state.value.state === 'approved' ? 'success'
                                : state.value.state === 'revoked' ? 'danger' : 'warning'}>
                                {catalogStateLabel(state.value.state, t)}
                              </Badge>
                              <Badge tone={state.value.syncState === 'fresh' ? 'success'
                                : state.value.syncState === 'stale' ? 'warning' : 'neutral'}>
                                {state.value.syncState ? syncStateLabel(state.value.syncState, t) : '—'}
                              </Badge>
                              <Badge tone="neutral">{t('目录修订')} {state.value.catalogRevision}</Badge>
                              <Badge tone="info">{t('模型')}：{state.value.modelIds.length}</Badge>
                              <Badge tone="info">{t('已审核')}：{state.value.approvedModelIds}</Badge>
                              <Badge tone="info">{t('别名')}：{state.value.approvedAliases}</Badge>
                              <Badge tone={state.value.published ? 'success' : 'warning'}>
                                {state.value.published ? t('已发布') : t('未发布')}
                              </Badge>
                              <Badge tone={state.value.customerVisible ? 'success' : 'neutral'}>
                                {state.value.customerVisible ? t('客户可见') : t('客户不可见')}
                              </Badge>
                              <Badge tone={state.value.routeEligible ? 'success' : 'warning'}>
                                {state.value.routeEligible ? t('模型可参与路由') : t('模型不参与路由')}
                              </Badge>
                            </div>
                            {state.value.syncError && (
                              <p className="a2a-system-notice" role="status">
                                <Badge tone="warning">{t('同步失败')}</Badge>{' '}
                                {syncErrorLabel(state.value.syncError, t)}
                              </p>
                            )}
                            {state.value.blockers.length > 0 && (
                              <div className="a2a-system-badges">
                                {state.value.blockers.map(blocker => (
                                  <Badge key={blocker} tone="danger">{blockerLabel(blocker, t)}</Badge>
                                ))}
                              </div>
                            )}
                            {state.value.preflight.length > 0 && (
                              <details className="a2a-system-details">
                                <summary>{t('路由预检明细')}（{state.value.preflight.length}）</summary>
                                <ul className="a2a-system-sublist">
                                  {state.value.preflight.map(row => (
                                    <li key={row.modelId}>
                                      <code>{row.modelId}</code>{' '}
                                      <Badge tone={row.routeEligible ? 'success' : 'warning'}>
                                        {row.routeEligible ? t('可参与路由') : routeReasonLabel(row.reason, t)}
                                      </Badge>
                                    </li>
                                  ))}
                                </ul>
                              </details>
                            )}
                          </>
                        ) : <FailureNotice failure={state} path={ENDPOINTS.catalog(account.id)} />}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 签到 / 任务 ─────────────────────────── */

function CheckinsSection({ checkins, taskGrants }: {
  checkins: Loaded<CheckinsData>;
  taskGrants: Loaded<TaskGrantsView>;
}): JSX.Element {
  const { t } = useTranslation();
  const capabilityCounts = checkins.kind === 'ready'
    ? countValues(checkins.value.accounts.map(row => row.capability?.state ?? 'unknown')) : {};
  return (
    <SectionCard testId="system-checkins">
      <div className="a2a-system-card-head">
        <h2>{t('签到与受控任务')}</h2>
        <Link to={PLUGIN_PAGES.checkins}>{t('前往上游签到')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('签到能力区分 checkin、claims 与 tasks；不支持签到只说明不适用，不当作失败；自动签到默认关闭，奖励只读参考不执行。')}
      </p>
      {checkins.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(checkins.kind === 'disabled' || checkins.kind === 'not_integrated' || checkins.kind === 'error') && (
        <FailureNotice failure={checkins} path={ENDPOINTS.checkins} />
      )}
      {checkins.kind === 'ready' && (
        <>
          <div className="a2a-system-badges">
            <Badge tone={checkins.value.hostAvailable === true ? 'info' : 'warning'}>
              {t('签到宿主')}：{checkins.value.hostAvailable === true ? t('已接入') : t('不可用')}
            </Badge>
            <Badge tone="neutral">
              {t('自动签到默认')}：{checkins.value.autoDefault === true ? t('开启') : t('关闭')}
            </Badge>
            {Object.entries(capabilityCounts).map(([state, count]) => (
              <Badge key={state} tone={state === 'supported' ? 'success' : state === 'unsupported' ? 'neutral' : 'warning'}>
                {checkinCapabilityStateLabel(state, t)}：{count}
              </Badge>
            ))}
          </div>
          {checkins.value.accounts.length === 0 ? (
            <p>{t('尚无供应账号签到记录。')}</p>
          ) : (
            <ul className="a2a-system-list">
              {checkins.value.accounts.map(account => (
                <li key={account.accountId} data-testid={`system-checkin-${account.accountId}`}>
                  <div className="a2a-system-row-main">
                    {account.pluginId && <PluginIcon pluginId={account.pluginId} size={20} />}
                    <strong>{account.pluginId || '—'}</strong>
                    <span className="a2a-system-muted">{account.pluginVersion}</span>
                    <code>{account.accountId}</code>
                    <Badge tone={account.capability?.state === 'supported' ? 'success'
                      : account.capability?.state === 'unsupported' ? 'neutral' : 'warning'}>
                      {checkinCapabilityStateLabel(account.capability?.state ?? 'unknown', t)}
                    </Badge>
                    {account.plan && (
                      <Badge tone={account.plan.autoEnabled ? 'info' : 'neutral'}>
                        {account.plan.autoEnabled ? t('自动签到开启') : t('自动签到关闭')}
                      </Badge>
                    )}
                    {account.latest && (
                      <Badge tone={account.latest.status === 'confirmed' ? 'success' : 'warning'}>
                        {checkinOccurrenceLabel(account.latest.status, t)}
                      </Badge>
                    )}
                  </div>
                  <div className="a2a-system-muted">
                    {account.capability?.reason && (
                      <span>{checkinCapabilityReasonLabel(account.capability.reason, t)}{' '}</span>
                    )}
                    {account.capability?.method && <>· {t('方法')}：<code>{account.capability.method}</code> </>}
                    {account.plan?.exists && (
                      <>· {t('计划')}：<code>{account.plan.cron}</code> {account.plan.timezone} </>
                    )}
                    {account.latest?.verification && (
                      <>· {checkinVerificationLabel(account.latest.verification, t)}</>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <h3>{t('插件受控任务授权')}</h3>
      {taskGrants.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(taskGrants.kind === 'disabled' || taskGrants.kind === 'not_integrated' || taskGrants.kind === 'error') && (
        <FailureNotice failure={taskGrants} path={ENDPOINTS.taskGrants} />
      )}
      {taskGrants.kind === 'ready' && (
        <p data-testid="system-task-grants">
          {taskGrants.value.grantedTasks.length === 0
            ? t('尚未授权任何受控任务。')
            : `${t('已授权受控任务：')}${taskGrants.value.grantedTasks.join(', ')}`}
          {' '}
          <span className="a2a-system-muted">
            {t('受控任务授权只代表授权边界，不代表任务已经执行或通过验收。')}
          </span>
        </p>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 路由网络 ─────────────────────────── */

function RoutingSection({ network, histories }: {
  network: Loaded<RouteNetworkView>;
  histories: Record<string, Loaded<RouteHistoryView>>;
}): JSX.Element {
  const { t } = useTranslation();
  const summary = summarizeRouteNetwork(network.kind === 'ready' ? network.value : null);
  return (
    <SectionCard testId="system-routes">
      <div className="a2a-system-card-head">
        <h2>{t('路由候选、主备、排除原因与回滚')}</h2>
        <Link to={PLUGIN_PAGES.routing}>{t('查看路由网络')} →</Link>
      </div>
      <p className="a2a-system-hint">
        {t('路由版本、主备角色、优先级、权重、可用性与排除原因均来自后端；历史修订只读，不代表已回滚。')}
      </p>
      {network.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(network.kind === 'disabled' || network.kind === 'not_integrated' || network.kind === 'error') && (
        <FailureNotice failure={network} path={ENDPOINTS.routeNetwork} />
      )}
      {network.kind === 'ready' && (
        <>
          <div className="a2a-system-badges" data-testid="system-route-summary">
            <Badge tone="neutral">{t('路由版本')}：{network.value.routeVersion}</Badge>
            <Badge tone={network.value.runnerReady ? 'info' : 'warning'}>
              {network.value.runnerReady ? t('运行器已接入') : t('运行器未就绪（不参与路由）')}
            </Badge>
            <Badge tone="neutral">{t('渠道')}：{network.value.channels.length}</Badge>
            <Badge tone="neutral">{t('模型')}：{summary.modelCount}</Badge>
            <Badge tone="info">{t('候选')}：{summary.candidateCount}</Badge>
            <Badge tone="success">{t('可参与')}：{summary.eligibleCount}</Badge>
            <Badge tone="warning">{t('已排除')}：{summary.candidateCount - summary.eligibleCount}</Badge>
            <Badge tone="info">{t('主备')}：{summary.primaryCount} / {summary.backupCount}</Badge>
          </div>
          {Object.entries(summary.excludedReasons).length > 0 && (
            <div className="a2a-system-badges">
              {Object.entries(summary.excludedReasons).map(([reason, count]) => (
                <Badge key={reason} tone="warning">{routeReasonLabel(reason, t)}：{count}</Badge>
              ))}
            </div>
          )}
          <h3>{t('路由渠道与历史修订')}</h3>
          {network.value.channels.length === 0 ? (
            <p>{t('尚未配置插件路由渠道。')}</p>
          ) : (
            <ul className="a2a-system-list">
              {network.value.channels.map(channel => {
                const history = histories[channel.channelId];
                const rollbackCandidates = history?.kind === 'ready' ? history.value.revisions.length : 0;
                return (
                  <li key={channel.channelId} data-testid={`system-route-channel-${channel.channelId}`}>
                    <div className="a2a-system-row-main">
                      <strong>{channel.name || channel.channelId}</strong>
                      <code>{channel.channelId}</code>
                      <Badge tone="neutral">{t('模式')}：{channel.mode}</Badge>
                      <Badge tone="neutral">{t('修订')} {channel.revision}</Badge>
                      {history === undefined || history.kind === 'loading' ? (
                        <Badge tone="neutral">{t('历史修订加载中…')}</Badge>
                      ) : history.kind === 'ready' ? (
                        <Badge tone={rollbackCandidates > 0 ? 'info' : 'neutral'}>
                          {t('可回滚修订')}：{rollbackCandidates} / {t('保留')} {history.value.retention}
                        </Badge>
                      ) : (
                        <Badge tone="warning">{t('历史修订不可用')}</Badge>
                      )}
                    </div>
                    {channel.accounts.length > 0 && (
                      <ul className="a2a-system-sublist">
                        {channel.accounts.map(account => (
                          <li key={account.accountId}>
                            <code>{account.accountId}</code> · {account.role} · {t('优先级')} {account.priority}
                            {' · '}{t('权重')} {account.weight}
                            {' '}
                            <Badge tone={account.available ? 'success' : 'warning'}>
                              {account.available ? t('可用') : routeReasonLabel(account.reason ?? account.accountStatus, t)}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <h3>{t('模型候选与排除原因')}</h3>
          {network.value.models.length === 0 ? (
            <p>{t('尚无插件路由候选模型。')}</p>
          ) : (
            <ul className="a2a-system-list">
              <CappedList total={network.value.models.length}>
                {network.value.models.map(model => (
                  <li key={model.publicModel} data-testid={`system-route-model-${model.publicModel}`}>
                    <div className="a2a-system-row-main">
                      <strong>{model.publicModel}</strong>
                      <Badge tone="neutral">{t('候选')}：{model.candidates.length}</Badge>
                    </div>
                    <ul className="a2a-system-sublist">
                      {model.candidates.map(candidate => (
                        <li key={`${candidate.accountId}:${candidate.modelId}`}>
                          <code>{candidate.modelId}</code> · <code>{candidate.accountId}</code>
                          {' · '}{candidate.pluginId}{candidate.pluginVersion ? `@${candidate.pluginVersion}` : ''}
                          {candidate.role && <> · {candidate.role}</>}
                          {candidate.priority !== null && <> · {t('优先级')} {candidate.priority}</>}
                          {candidate.weight !== null && <> · {t('权重')} {candidate.weight}</>}
                          {' '}
                          <Badge tone={candidate.eligible ? 'success' : 'warning'}>
                            {candidate.eligible ? t('可参与路由') : routeReasonLabel(candidate.reason, t)}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </CappedList>
            </ul>
          )}
          <p className="a2a-system-hint">
            {t('插件候选目前不经过通用 routing policy（weighted/round_robin/ranked/sticky）；发布与回滚仍需在后端路由页确认。')}
          </p>
        </>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 能力 / 权限 / 信任 ─────────────────────────── */

function CapabilitiesSection({ installs, sources }: {
  installs: Loaded<InstallsData>;
  sources: Loaded<SourcesData>;
}): JSX.Element {
  const { t } = useTranslation();
  const aggregate = aggregatePermissions(installs.kind === 'ready' ? installs.value : null);
  const verificationCounts = installs.kind === 'ready'
    ? countValues(installs.value.installs.flatMap(row => row.versions.map(version => version.verificationState || 'not_checked')))
    : {};
  const signatureCounts = installs.kind === 'ready'
    ? countValues(installs.value.installs.flatMap(row => row.versions.map(version => version.signatureState || 'not_checked')))
    : {};
  const trustedKeys = sources.kind === 'ready'
    ? sources.value.sources.reduce((total, source) => total + source.trustedKeys, 0) : null;
  return (
    <SectionCard testId="system-capabilities">
      <h2>{t('能力、权限与签名信任汇总（来自已安装版本）')}</h2>
      <p className="a2a-system-hint">
        {t('以下汇总只统计后端返回的已安装版本权限声明与验证/签名状态，不代表宿主已实现全部能力或已完成运行验收。')}
      </p>
      {installs.kind === 'ready' ? (
        <>
          <div className="a2a-system-badges">
            {Object.entries(verificationCounts).map(([state, count]) => (
              <Badge key={`v-${state}`} tone={state === 'verified' ? 'success' : state === 'unsigned' ? 'warning' : 'danger'}>
                {t('验证')}：{state} × {count}
              </Badge>
            ))}
            {Object.entries(signatureCounts).map(([state, count]) => (
              <Badge key={`s-${state}`} tone={state === 'verified' ? 'success' : 'neutral'}>
                {t('签名')}：{state} × {count}
              </Badge>
            ))}
            {trustedKeys !== null && (
              <Badge tone="info">{t('来源信任密钥')}：{trustedKeys}</Badge>
            )}
          </div>
          <div className="a2a-system-table-wrap">
            <table className="a2a-system-table">
              <thead>
                <tr>
                  <th scope="col">{t('权限维度')}</th>
                  <th scope="col">{t('不同声明数')}</th>
                  <th scope="col">{t('声明明细（出现次数）')}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">requires</th>
                  <td>{aggregate.distinctRequires.length}</td>
                  <td>
                    {aggregate.distinctRequires.length === 0 ? '—' : aggregate.distinctRequires.map(item => (
                      <Badge key={item.name} tone="neutral">{item.name} × {item.count}</Badge>
                    ))}
                  </td>
                </tr>
                <tr>
                  <th scope="row">helpers</th>
                  <td>{aggregate.distinctHelpers.length}</td>
                  <td>
                    {aggregate.distinctHelpers.length === 0 ? '—' : aggregate.distinctHelpers.map(item => (
                      <Badge key={item.name} tone="neutral">{item.name} × {item.count}</Badge>
                    ))}
                  </td>
                </tr>
                <tr>
                  <th scope="row">origins</th>
                  <td>{aggregate.distinctOrigins.length}</td>
                  <td>
                    {aggregate.distinctOrigins.length === 0 ? '—' : aggregate.distinctOrigins.map(item => (
                      <Badge key={item.name} tone="neutral">{item.name} × {item.count}</Badge>
                    ))}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="a2a-system-muted">{t('安装记录未读取，无权限汇总。')}</p>
      )}
    </SectionCard>
  );
}

/* ─────────────────────────── 缺口矩阵与护栏 ─────────────────────────── */

function GapMatrixSection(): JSX.Element {
  const { t } = useTranslation();
  return (
    <SectionCard testId="system-gap-matrix">
      <h2>{t('A2A v3.7.4 全插件系统缺口快照（文档口径）')}</h2>
      <p className="a2a-system-hint">
        {t('来源：{{gapDoc}}（快照日期 {{date}}）；上游基线 {{upstream}}（{{commit}}）。✅/◐ 只代表代码与仓库测试，不代表真实账号或真实上游验收通过。', {
          gapDoc: A2A_V374_BASELINE.gapDoc,
          date: A2A_V374_BASELINE.snapshotDate,
          upstream: A2A_V374_BASELINE.upstream,
          commit: A2A_V374_BASELINE.commit.slice(0, 12),
        })}
      </p>
      <p className="a2a-system-hint" data-testid="system-gap-total">
        {t('契约项合计')}：{A2A_V374_GAP_TOTAL.items} · {t('已实现+测试')} {A2A_V374_GAP_TOTAL.done}
        {' · '}{t('部分实现')} {A2A_V374_GAP_TOTAL.partial}
        {' · '}{t('未实现')} {A2A_V374_GAP_TOTAL.missing}
        {' · '}{t('上游拒绝/本机阻塞')} {A2A_V374_GAP_TOTAL.blocked}
      </p>
      <div className="a2a-system-table-wrap">
        <table className="a2a-system-table">
          <thead>
            <tr>
              <th scope="col">{t('域')}</th>
              <th scope="col">{t('条目')}</th>
              <th scope="col">✅</th>
              <th scope="col">◐</th>
              <th scope="col">✗</th>
              <th scope="col">⛔</th>
            </tr>
          </thead>
          <tbody>
            {A2A_V374_GAP_DOMAINS.map(domain => (
              <tr key={domain.id} data-testid={`system-gap-domain-${domain.id}`}>
                <th scope="row">{domain.id} · {t(domain.labelKey)}</th>
                <td>{domain.items}</td>
                <td>{domain.done}</td>
                <td>{domain.partial}</td>
                <td>{domain.missing}</td>
                <td>{domain.blocked}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>{t('影响全系统宣称的 P0 缺口')}</h3>
      <ul className="a2a-system-sublist">
        {A2A_V374_P0_GAPS.map(item => (
          <li key={item.key}>{t(item.labelKey)}</li>
        ))}
      </ul>
    </SectionCard>
  );
}

function GuardrailCard(): JSX.Element {
  const { t } = useTranslation();
  return (
    <SectionCard testId="system-guardrail">
      <h2>{t('四态与证据范围')}</h2>
      <ul className="a2a-system-rules">
        <li><Badge tone="success">{t('通过')}</Badge> {t('需要真实运行/健康成功证据；当前后端未暴露运行健康接口，因此本页不会把任何插件族标为通过。')}</li>
        <li><Badge tone="neutral">{t('不适用')}</Badge> {t('上游契约明确不加载该插件形态（例如非 provider 扩展）。')}</li>
        <li><Badge tone="warning">{t('未验证')}</Badge> {t('仅有配置、目录、安装或离线证据，尚未完成真实运行或真实账号/上游验收。')}</li>
        <li><Badge tone="danger">{t('阻塞')}</Badge> {t('接口不可用、运行器未就绪，或契约要求的宿主能力未实现（如脚本 provider 宿主）。')}</li>
        <li>{t('目录声明、预览、合成样本、单测与静态检查永远不计为「已运行」或「已兼容」。')}</li>
      </ul>
      <p className="a2a-system-hint">
        {t('上游目录事实来源：{{doc}}；实现与缺口账本：{{gapDoc}}。真实账号/真实上游验收数：0。', {
          doc: A2A_V374_BASELINE.baselineDoc,
          gapDoc: A2A_V374_BASELINE.gapDoc,
        })}
      </p>
    </SectionCard>
  );
}

/* ─────────────────────────── 页面主体 ─────────────────────────── */

export default function PluginSystemCompatibility(): JSX.Element {
  const { t } = useTranslation();
  const [reloadKey, setReloadKey] = useState(0);
  const [sources, setSources] = useState<Loaded<SourcesData>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Loaded<InstallsData>>({ kind: 'loading' });
  const [locks, setLocks] = useState<Loaded<SourceLockView[]>>({ kind: 'loading' });
  const [accounts, setAccounts] = useState<Loaded<ProviderAccountView[]>>({ kind: 'loading' });
  const [preEnrollments, setPreEnrollments] = useState<Loaded<PreEnrollView[]>>({ kind: 'loading' });
  const [checkins, setCheckins] = useState<Loaded<CheckinsData>>({ kind: 'loading' });
  const [taskGrants, setTaskGrants] = useState<Loaded<TaskGrantsView>>({ kind: 'loading' });
  const [network, setNetwork] = useState<Loaded<RouteNetworkView>>({ kind: 'loading' });
  const [catalogs, setCatalogs] = useState<Record<string, Loaded<CatalogView>>>({});
  const [histories, setHistories] = useState<Record<string, Loaded<RouteHistoryView>>>({});

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSources({ kind: 'loading' });
    setInstalls({ kind: 'loading' });
    setLocks({ kind: 'loading' });
    setAccounts({ kind: 'loading' });
    setPreEnrollments({ kind: 'loading' });
    setCheckins({ kind: 'loading' });
    setTaskGrants({ kind: 'loading' });
    setNetwork({ kind: 'loading' });
    setCatalogs({});
    setHistories({});

    const track = <T,>(promise: Promise<Loaded<T>>, set: (value: Loaded<T>) => void) => {
      promise
        .then(value => { if (!signal.aborted) set(value); })
        .catch(() => { if (!signal.aborted) set({ kind: 'error' }); });
    };

    track(fetchResource(ENDPOINTS.sources, signal, parsePluginSources), setSources);
    track(fetchResource(ENDPOINTS.installs, signal, parseInstalls), setInstalls);
    track(fetchResource(ENDPOINTS.sourceLocks, signal, parseSourceLocks), setLocks);
    track(fetchResource(ENDPOINTS.providerAccounts, signal, parseProviderAccounts), setAccounts);
    track(fetchResource(ENDPOINTS.checkins, signal, parseCheckins), setCheckins);
    track(fetchResource(ENDPOINTS.taskGrants, signal, parseTaskGrants), setTaskGrants);

    fetchResource(ENDPOINTS.preEnrollments, signal, parsePreEnrollments)
      .then(result => {
        if (signal.aborted) return;
        setPreEnrollments(result);
        if (result.kind !== 'ready') return;
        const active = result.value.filter(row => row.status !== 'revoked');
        const firstBatch = active.slice(0, MAX_CATALOG_ACCOUNTS);
        const deferred = active.slice(MAX_CATALOG_ACCOUNTS);
        if (deferred.length > 0) {
          setCatalogs(previous => {
            const next = { ...previous };
            for (const row of deferred) next[row.id] = { kind: 'deferred' };
            return next;
          });
        }
        for (const row of firstBatch) {
          void fetchResource(ENDPOINTS.catalog(row.id), signal, parseCatalog)
            .then(catalog => {
              if (signal.aborted) return;
              setCatalogs(previous => ({ ...previous, [row.id]: catalog }));
            })
            .catch(() => {
              if (signal.aborted) return;
              setCatalogs(previous => ({ ...previous, [row.id]: { kind: 'error' } }));
            });
        }
      })
      .catch(() => { if (!signal.aborted) setPreEnrollments({ kind: 'error' }); });

    fetchResource(ENDPOINTS.routeNetwork, signal, parseRouteNetwork)
      .then(result => {
        if (signal.aborted) return;
        setNetwork(result);
        if (result.kind !== 'ready') return;
        const channels = result.value.channels.slice(0, MAX_ROUTE_HISTORIES);
        for (const channel of channels) {
          void fetchResource(ENDPOINTS.routeHistory(channel.channelId), signal, parseRouteHistory)
            .then(history => {
              if (signal.aborted) return;
              setHistories(previous => ({ ...previous, [channel.channelId]: history }));
            })
            .catch(() => {
              if (signal.aborted) return;
              setHistories(previous => ({ ...previous, [channel.channelId]: { kind: 'error' } }));
            });
        }
      })
      .catch(() => { if (!signal.aborted) setNetwork({ kind: 'error' }); });

    return () => controller.abort();
  }, [reloadKey]);

  const loading = sources.kind === 'loading' || installs.kind === 'loading' || locks.kind === 'loading'
    || accounts.kind === 'loading' || preEnrollments.kind === 'loading' || checkins.kind === 'loading'
    || taskGrants.kind === 'loading' || network.kind === 'loading';

  const catalogStates = Object.values(catalogs);
  const catalogSummary = summaryOfSubResources(preEnrollments, catalogStates);
  const historyStates = Object.values(histories);
  const historySummary = summaryOfSubResources(network, historyStates);

  const familyRows = buildFamilyRows({
    sources: sources.kind === 'ready' ? sources.value : null,
    installs: installs.kind === 'ready' ? installs.value : null,
  });

  return (
    <div className="a2a-system-page" data-testid="plugin-system-page">
      <header className="a2a-system-header">
        <div>
          <h1>{t('A2A 插件系统')}</h1>
          <p>
            {t('按 A2A v3.7.4 契约展示全部插件族与生命周期、账号、模型、签到与路由的实时后端状态。')}
          </p>
          <p className="a2a-system-muted">
            {t('上游基线：{{upstream}}（{{commit}}）', {
              upstream: A2A_V374_BASELINE.upstream,
              commit: A2A_V374_BASELINE.commit.slice(0, 12),
            })}
          </p>
        </div>
        <div className="a2a-system-header-actions">
          <Button
            variant="outline"
            size="sm"
            loading={loading}
            onClick={() => setReloadKey(value => value + 1)}
          >
            {t('刷新状态')}
          </Button>
          <nav className="a2a-system-nav" aria-label={t('插件页面导航')}>
            <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
            <Link to={PLUGIN_PAGES.compatibility}>{t('兼容矩阵')}</Link>
            <Link to={PLUGIN_PAGES.center}>{t('插件安装管理')}</Link>
          </nav>
        </div>
      </header>

      <GuardrailCard />

      <SectionCard testId="system-endpoints">
        <h2>{t('实时数据来源与接入状态')}</h2>
        <p className="a2a-system-hint">
          {t('以下为页面实际读取的只读管理端点及其真实响应分类；503 表示部署未启用，404 表示后端未接入，均不当作空列表或已就绪。')}
        </p>
        <ul className="a2a-system-endpoints">
          <EndpointRow
            testId="system-endpoint-sources"
            label={t('插件源与目录')}
            path={ENDPOINTS.sources}
            state={sources}
            detail={sources.kind === 'ready' ? `${sources.value.sources.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-installs"
            label={t('安装记录')}
            path={ENDPOINTS.installs}
            state={installs}
            detail={installs.kind === 'ready' ? `${installs.value.installs.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-source-locks"
            label={t('来源固定证据')}
            path={ENDPOINTS.sourceLocks}
            state={locks}
            detail={locks.kind === 'ready' ? `${locks.value.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-pre-enrollments"
            label={t('账号预登记')}
            path={ENDPOINTS.preEnrollments}
            state={preEnrollments}
            detail={preEnrollments.kind === 'ready' ? `${preEnrollments.value.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-catalogs"
            label={t('模型草稿')}
            path="/api/plugins/accounts/pre-enrollments/:id/catalog"
            state={catalogSummary}
            detail={catalogStates.length > 0 ? `${catalogStates.filter(state => state.kind === 'ready').length}/${catalogStates.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-accounts"
            label={t('账号')}
            path={ENDPOINTS.providerAccounts}
            state={accounts}
            detail={accounts.kind === 'ready' ? `${accounts.value.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-checkins"
            label={t('上游签到')}
            path={ENDPOINTS.checkins}
            state={checkins}
            detail={checkins.kind === 'ready' ? `${checkins.value.accounts.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-task-grants"
            label={t('受控任务授权')}
            path={ENDPOINTS.taskGrants}
            state={taskGrants}
            detail={taskGrants.kind === 'ready' ? `${taskGrants.value.grantedTasks.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-route-network"
            label={t('路由网络')}
            path={ENDPOINTS.routeNetwork}
            state={network}
            detail={network.kind === 'ready' ? `${network.value.channels.length}/${network.value.models.length}` : undefined}
          />
          <EndpointRow
            testId="system-endpoint-route-history"
            label={t('路由历史修订')}
            path="/api/plugins/route-channels/:id/history"
            state={historySummary}
            detail={historyStates.length > 0 ? `${historyStates.filter(state => state.kind === 'ready').length}/${historyStates.length}` : undefined}
          />
        </ul>
      </SectionCard>

      <FamilyMatrixSection
        rows={familyRows}
        runnerAttached={installs.kind === 'ready' ? installs.value.runnerAttached : null}
        runtimeAuthorized={installs.kind === 'ready' ? installs.value.runtimeAuthorized : null}
      />
      <SourcesSection sources={sources} locks={locks} />
      <InstallsSection installs={installs} />
      <AccountsSection accounts={accounts} preEnrollments={preEnrollments} />
      <ModelsSection preEnrollments={preEnrollments} catalogs={catalogs} />
      <CheckinsSection checkins={checkins} taskGrants={taskGrants} />
      <RoutingSection network={network} histories={histories} />
      <CapabilitiesSection installs={installs} sources={sources} />
      <GapMatrixSection />
      <p className="a2a-system-hint">
        {t('固定契约族：{{families}}；分类不包含包名白名单。', {
          families: A2A_FAMILY_DEFS.map(def => t(def.labelKey)).join(' / '),
        })}
      </p>
    </div>
  );
}

import PluginIcon from '../components/plugins/PluginIcon';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card, SkeletonList } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import matrixJson from '../lib/plugin-compatibility.json';
import { summarizeMatrix, type CompatibilityMatrix } from '../lib/pluginCompatibilityMatrix';
import {
  PLUGIN_OVERVIEW_SHORTCUTS,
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
  nextStepForReason,
  resourceStateLabel,
  routeReasonLabel,
  syncErrorLabel,
  syncStateLabel,
  type NextStep,
} from '../lib/pluginStatus';
import './PluginOverview.css';
import { discoverySummary } from '../components/plugins/PluginSourceDiscovery';

type Loaded<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'disabled' }
  | { kind: 'not_integrated' }
  | { kind: 'deferred' }
  | { kind: 'error'; status?: number };

type Failure = Exclude<Loaded<never>, { kind: 'loading' } | { kind: 'ready' } | { kind: 'deferred' }>;

const ENDPOINTS = {
  sources: '/api/plugins/sources',
  installs: '/api/plugins/installs',
  accounts: '/api/plugins/provider-accounts',
  checkins: '/api/plugins/checkins',
  preEnrollments: '/api/plugins/accounts/pre-enrollments',
  catalog: (id: string) => `/api/plugins/accounts/pre-enrollments/${encodeURIComponent(id)}/catalog`,
  sourceLocks: '/api/plugins/package/source-locks',
} as const;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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

/* ─── 响应解析（只读取已知字段，不推导后端未给出的状态） ─── */

type SourceRow = {
  id: string;
  url: string;
  revision: number;
  snapshot: { revision: number; catalogSha256: string; schemaVersion: number; entries: number; discovered: number | null | undefined } | null;
};

function parseSources(data: Record<string, unknown>): SourceRow[] | null {
  if (!Array.isArray(data.sources) || data.sources.length > 64) return null;
  const rows: SourceRow[] = [];
  for (const item of data.sources) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.url !== 'string') return null;
    const snap = row.snapshot === null || row.snapshot === undefined ? null : obj(row.snapshot);
    rows.push({
      id: row.id,
      url: row.url,
      revision: num(row.revision) ?? 0,
      snapshot: snap ? {
        revision: num(snap.revision) ?? 0,
        catalogSha256: str(snap.catalog_sha256) ?? '',
        schemaVersion: num(snap.schema_version) ?? 0,
        entries: Array.isArray(snap.entries) ? snap.entries.length : 0,
        discovered: snap.upstream_discovery === undefined ? undefined : discoverySummary(snap.upstream_discovery) ?? null,
      } : null,
    });
  }
  return rows;
}

type VersionRow = {
  version: string;
  packageKind: string;
  category: string;
  verificationState: string;
  signatureState: string;
  archiveSha256: string;
  installed: boolean;
};

type InstallRow = {
  pluginId: string;
  revision: number;
  state: string;
  activeVersion: string | null;
  // Additive per-install flags from GET /api/plugins/installs. `null` means the
  // backend did not report them; callers must stay conservative in that case.
  runnerAttached: boolean | null;
  runtimeAuthorized: boolean | null;
  updatable: boolean;
  updateVersion: string | null;
  versions: VersionRow[];
};

type InstallsData = {
  installs: InstallRow[];
  runnerAttached: boolean;
  runtimeAuthorized: boolean;
};

function optionalBool(value: unknown): { ok: true; value: boolean | null } | { ok: false } {
  if (value === undefined) return { ok: true, value: null };
  return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
}

function parseInstalls(data: Record<string, unknown>): InstallsData | null {
  if (!Array.isArray(data.installs) || data.installs.length > 128) return null;
  const installs: InstallRow[] = [];
  for (const item of data.installs) {
    const row = obj(item);
    if (!row || typeof row.plugin_id !== 'string' || typeof row.state !== 'string') return null;
    const runnerAttached = optionalBool(row.runner_attached);
    const runtimeAuthorized = optionalBool(row.runtime_authorized);
    const updatable = optionalBool(row.updatable);
    if (!runnerAttached.ok || !runtimeAuthorized.ok || !updatable.ok) return null;
    let updateVersion: string | null = null;
    if (row.update !== undefined && row.update !== null) {
      const update = obj(row.update);
      if (!update || typeof update.candidate_version !== 'string' || update.candidate_version.length === 0) return null;
      updateVersion = update.candidate_version;
    }
    if (updatable.value === true && updateVersion === null) return null;
    const versionsObj = obj(row.versions) ?? {};
    const versions: VersionRow[] = [];
    for (const [version, value] of Object.entries(versionsObj).slice(0, 16)) {
      const record = obj(value);
      if (!record) continue;
      versions.push({
        version: str(record.version) ?? version,
        packageKind: str(record.package_kind) ?? '',
        category: str(record.category) ?? '',
        verificationState: str(record.verification_state) ?? '',
        signatureState: str(record.signature_state) ?? '',
        archiveSha256: str(record.archive_sha256) ?? '',
        installed: record.installed === true,
      });
    }
    installs.push({
      pluginId: row.plugin_id,
      revision: num(row.revision) ?? 1,
      state: row.state,
      activeVersion: str(row.active_version),
      runnerAttached: runnerAttached.value,
      runtimeAuthorized: runtimeAuthorized.value,
      updatable: updatable.value === true,
      updateVersion,
      versions,
    });
  }
  return {
    installs,
    runnerAttached: data.runner_attached === true,
    runtimeAuthorized: data.runtime_authorized === true,
  };
}

type ProviderAccountRow = {
  id: string;
  tenantId: string;
  channelId: string;
  provider: string;
  status: string;
  revision: number;
  generation: number;
  credential: { present: boolean; expiresAtMs: number | null } | null;
  dispatch: { eligible: boolean; reason: string } | null;
};

function parseProviderAccounts(data: Record<string, unknown>): ProviderAccountRow[] | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const rows: ProviderAccountRow[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.status !== 'string') return null;
    const credential = obj(row.credential);
    const dispatch = obj(row.dispatch);
    rows.push({
      id: row.id,
      tenantId: str(row.tenant_id) ?? '',
      channelId: str(row.channel_id) ?? '',
      provider: str(row.provider) ?? '',
      status: row.status,
      revision: num(row.revision) ?? 0,
      generation: num(row.generation) ?? 0,
      credential: credential ? {
        present: credential.present === true,
        expiresAtMs: num(credential.expires_at_ms),
      } : null,
      dispatch: dispatch && typeof dispatch.reason === 'string' ? {
        eligible: dispatch.eligible === true,
        reason: dispatch.reason,
      } : null,
    });
  }
  return rows;
}

type CheckinAccountRow = {
  accountId: string;
  pluginId: string;
  pluginVersion: string;
  accountActive: boolean;
  capability: { state: string; reason: string } | null;
  plan: { cron: string; timezone: string; autoEnabled: boolean } | null;
  latest: { day: string; status: string; verification: string | null } | null;
};

type CheckinData = {
  accounts: CheckinAccountRow[];
  hostAvailable: boolean | null;
  autoDefault: boolean | null;
  customerSeparate: boolean | null;
};

function parseCheckins(data: Record<string, unknown>): CheckinData | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const accounts: CheckinAccountRow[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.account_id !== 'string') return null;
    const capability = obj(row.capability);
    const plan = obj(row.plan);
    const latest = row.latest === null || row.latest === undefined ? null : obj(row.latest);
    const verification = latest ? obj(latest.verification) : undefined;
    accounts.push({
      accountId: row.account_id,
      pluginId: str(row.plugin_id) ?? '',
      pluginVersion: str(row.plugin_version) ?? '',
      accountActive: row.account_active === true,
      capability: capability && typeof capability.state === 'string' ? {
        state: capability.state,
        reason: str(capability.reason) ?? '',
      } : null,
      plan: plan ? {
        cron: str(plan.cron) ?? '',
        timezone: str(plan.timezone) ?? '',
        autoEnabled: plan.auto_enabled === true,
      } : null,
      latest: latest && typeof latest.status === 'string' ? {
        day: str(latest.occurrence_day) ?? '',
        status: latest.status,
        verification: verification && typeof verification.outcome === 'string' ? verification.outcome : null,
      } : null,
    });
  }
  return {
    accounts,
    hostAvailable: typeof data.host_available === 'boolean' ? data.host_available : null,
    autoDefault: typeof data.auto_checkin_default === 'boolean' ? data.auto_checkin_default : null,
    customerSeparate: typeof data.customer_checkin_separate === 'boolean' ? data.customer_checkin_separate : null,
  };
}

type PreEnrollRow = {
  id: string;
  status: string;
  revision: number;
  packageId: string;
  version: string;
  archiveSha256: string;
};

function parsePreEnrollments(data: Record<string, unknown>): PreEnrollRow[] | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const rows: PreEnrollRow[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.status !== 'string') return null;
    const lock = obj(row.source_lock);
    rows.push({
      id: row.id,
      status: row.status,
      revision: num(row.revision) ?? 1,
      packageId: lock ? str(lock.id) ?? '' : '',
      version: lock ? str(lock.version) ?? '' : '',
      archiveSha256: lock ? str(lock.archive_sha256) ?? '' : '',
    });
  }
  return rows;
}

type PreflightRow = { modelId: string; routeEligible: boolean; reason: string };

type CatalogRow = {
  modelIds: string[];
  state: string;
  syncState: string | null;
  syncError: string | null;
  blockers: string[];
  preflight: PreflightRow[];
  published: boolean;
  customerVisible: boolean;
  routeEligible: boolean;
  publishedModels: string[];
  routeVersion: number | null;
};

// Backend catalog limits (src/plugin_package/account_registry.rs): up to 1024
// staged models and up to 1024 approved aliases/published rows per account.
const CATALOG_MODEL_LIMIT = 1024;

function parseCatalog(data: Record<string, unknown>): CatalogRow | null {
  const row = obj(data.catalog);
  if (!row || !Array.isArray(row.model_ids) || row.model_ids.length > CATALOG_MODEL_LIMIT) return null;
  if (!row.model_ids.every(id => typeof id === 'string')) return null;
  const modelIds = row.model_ids as string[];
  const preflight: PreflightRow[] = [];
  if (row.route_preflight !== undefined && !Array.isArray(row.route_preflight)) return null;
  if (Array.isArray(row.route_preflight)) {
    if (row.route_preflight.length > CATALOG_MODEL_LIMIT) return null;
    for (const item of row.route_preflight) {
      const entry = obj(item);
      if (!entry || typeof entry.model_id !== 'string' ||
          typeof entry.route_eligible !== 'boolean' || typeof entry.reason !== 'string') {
        return null;
      }
      preflight.push({ modelId: entry.model_id, routeEligible: entry.route_eligible, reason: entry.reason });
    }
  }
  const blockers = Array.isArray(row.publication_blockers)
    ? row.publication_blockers.filter((item): item is string => typeof item === 'string').slice(0, 16)
    : [];
  const publishedModels: string[] = [];
  if (Array.isArray(row.published_models)) {
    for (const item of row.published_models.slice(0, CATALOG_MODEL_LIMIT)) {
      if (typeof item === 'string') publishedModels.push(item);
      else {
        const model = obj(item);
        const name = model ? str(model.public_model) : null;
        if (name) publishedModels.push(name);
      }
    }
  }
  const state = typeof row.state === 'string'
    ? row.state
    : modelIds.length === 0 ? 'not_staged' : 'draft';
  return {
    modelIds,
    state,
    syncState: typeof row.sync_state === 'string' ? row.sync_state : null,
    syncError: typeof row.sync_error === 'string' ? row.sync_error : null,
    blockers,
    preflight,
    published: row.published === true,
    customerVisible: row.customer_visible === true,
    routeEligible: row.route_eligible === true,
    publishedModels,
    routeVersion: num(row.route_version),
  };
}

type LockRow = { id: string; version: string; archiveSha256: string };

function parseLocks(data: Record<string, unknown>): LockRow[] | null {
  if (!Array.isArray(data.locks) || data.locks.length > 128) return null;
  const rows: LockRow[] = [];
  for (const item of data.locks) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string') return null;
    rows.push({
      id: row.id,
      version: str(row.version) ?? '',
      archiveSha256: str(row.archive_sha256) ?? '',
    });
  }
  return rows;
}

/* ─── 展示小件 ─── */

function NextLink({ step }: { step: NextStep | null }): JSX.Element | null {
  const { t } = useTranslation();
  if (!step) return null;
  return <Link className="plugin-overview-next" to={step.path}>{t(step.labelKey)} →</Link>;
}

function FailureNotice({ failure, path }: { failure: Failure; path: string }): JSX.Element {
  const { t } = useTranslation();
  if (failure.kind === 'disabled') {
    return (
      <p className="plugin-overview-notice" role="status">
        <Badge tone="warning">{t('当前部署未启用')}</Badge>{' '}
        {t('该接口返回 503：当前部署未启用，不能视为空列表或已就绪。')} <code>{path}</code>
      </p>
    );
  }
  if (failure.kind === 'not_integrated') {
    return (
      <p className="plugin-overview-notice" role="status">
        <Badge tone="neutral">{t('未接入')}</Badge>{' '}
        {t('后端尚未接入该接口（404），相关能力未验证。')} <code>{path}</code>
      </p>
    );
  }
  return (
    <p className="plugin-overview-notice" role="alert">
      <Badge tone="danger">{t('读取失败')}</Badge>{' '}
      {failure.status ? t('读取失败（HTTP {{status}}）。', { status: failure.status }) : t('读取失败，请稍后重试。')}{' '}
      <code>{path}</code>
    </p>
  );
}

function LoadingLine({ label }: { label: string }): JSX.Element {
  return <p className="plugin-overview-loading" role="status">{label}</p>;
}

/* ─── 各分区 ─── */

function PluginCenterSection({ sources, installs }: {
  sources: Loaded<SourceRow[]>;
  installs: Loaded<InstallsData>;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-center-title" data-testid="overview-center">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-center-title">{t('插件源与安装记录')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.center, labelKey: '前往安装管理' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('总览只显示状态。添加来源、校验、批准安装、启停和回滚请前往安装管理。预览和离线证据不等于已安装或获准运行。')}
      </p>
      <h3>{t('插件源')} <code>{ENDPOINTS.sources}</code></h3>
      {sources.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(sources.kind === 'disabled' || sources.kind === 'not_integrated' || sources.kind === 'error') && (
        <FailureNotice failure={sources} path={ENDPOINTS.sources} />
      )}
      {sources.kind === 'ready' && (
        sources.value.length === 0
          ? <p>{t('尚未配置插件源。')}</p>
          : <ul className="plugin-overview-list">
            {sources.value.map(source => (
              <li key={source.id} data-testid={`overview-source-${source.id}`}>
                <div className="plugin-overview-row-main">
                  <strong>{source.id}</strong>
                  <code className="plugin-overview-url">{source.url}</code>
                </div>
                <div className="plugin-overview-badges">
                  <Badge tone="neutral">{t('修订 {{revision}}', { revision: source.revision })}</Badge>
                  {source.snapshot
                    ? <Badge tone="info">{t('目录快照 v{{revision}}', { revision: source.snapshot.revision })}</Badge>
                    : <Badge tone="warning">{t('尚未拉取目录快照')}</Badge>}
                </div>
                <details className="plugin-overview-details">
                  <summary>{t('源详情')}</summary>
                  <dl className="plugin-overview-meta">
                    <div><dt>{t('目录格式')}</dt><dd>{source.snapshot ? source.snapshot.schemaVersion : '—'}</dd></div>
                    {source.snapshot?.discovered !== undefined
                      ? <div><dt>{t('仅发现')}</dt><dd>{source.snapshot.discovered ?? '—'}</dd></div>
                      : <div><dt>{t('目录条目数')}</dt><dd>{source.snapshot ? source.snapshot.entries : '—'}</dd></div>}
                    <div className="plugin-overview-wide">
                      <dt>{t('目录 SHA-256')}</dt>
                      <dd><code className="plugin-overview-hash">{source.snapshot?.catalogSha256 || '—'}</code></dd>
                    </div>
                  </dl>
                </details>
              </li>
            ))}
          </ul>
      )}
      <h3>{t('安装记录')} <code>{ENDPOINTS.installs}</code></h3>
      {installs.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(installs.kind === 'disabled' || installs.kind === 'not_integrated' || installs.kind === 'error') && (
        <FailureNotice failure={installs} path={ENDPOINTS.installs} />
      )}
      {installs.kind === 'ready' && (
        <>
          <p className="plugin-overview-notice">
            {t('全局运行器：')}
            {installs.value.runnerAttached || installs.value.runtimeAuthorized
              ? <Badge tone="success">{t('运行器已接入')}</Badge>
              : <Badge tone="warning">{t('运行器未就绪（不参与路由）')}</Badge>}
            <span className="plugin-overview-gap" />
            {t('全局运行器状态不能证明单个插件版本可用。')}
          </p>
          {installs.value.installs.length === 0 ? <p>{t('暂无插件安装记录。')}</p> : (
            <ul className="plugin-overview-list">
              {installs.value.installs.map(install => {
                // Top-level flags cover the entire runner registry. Prefer the
                // additive per-install flags when the backend provides them;
                // otherwise stay conservative and never claim per-version readiness.
                const perInstallReady = install.runtimeAuthorized;
                const label = install.state === 'enabled'
                  ? perInstallReady !== null
                    ? installStateLabel(install.state, perInstallReady, t)
                    : installs.value.runtimeAuthorized
                      ? t('配置已启用 · 此版本运行状态未核验')
                      : installStateLabel(install.state, false, t)
                  : installStateLabel(install.state, false, t);
                const verifiedEnabled = install.state === 'enabled' && perInstallReady === true;
                const tone = verifiedEnabled ? 'success'
                  : install.state === 'enabled' && perInstallReady === false ? 'warning'
                    : install.state === 'approved' ? 'warning'
                      : install.state === 'disabled' || install.state === 'uninstalled' ? 'neutral' : 'info';
                const active = install.versions.find(version => version.version === install.activeVersion);
                return (
                  <li key={install.pluginId} data-testid={`overview-install-${install.pluginId}`}>
                    <div className="plugin-overview-row-main">
                      <PluginIcon pluginId={install.pluginId} size={20} />
                      <strong>{install.pluginId}</strong>
                      <span className="plugin-overview-muted" data-testid={`overview-install-state-${install.pluginId}`}>
                        {label}
                      </span>
                    </div>
                    <div className="plugin-overview-badges">
                      <Badge tone={tone}>{label}</Badge>
                      {install.state === 'approved' && <Badge tone="warning">{t('待批准启用')}</Badge>}
                      {install.activeVersion && <Badge tone="neutral">{t('活动版本')} {install.activeVersion}</Badge>}
                      {install.updatable && install.updateVersion && (
                        <span data-testid={`overview-install-update-${install.pluginId}`}>
                          <Badge tone="info">{t('可更新 {{version}}', { version: install.updateVersion })}</Badge>
                        </span>
                      )}
                    </div>
                    {install.updatable && install.updateVersion && (
                      <p className="plugin-overview-note">
                        {t('仅检查到新版本，未自动升级；请前往安装管理核验与更新。')}
                      </p>
                    )}
                    {install.runnerAttached === true && install.state === 'enabled'
                      && perInstallReady !== null && perInstallReady !== true && (
                      <p className="plugin-overview-note" data-testid={`overview-install-runner-${install.pluginId}`}>
                        {t('单个插件运行器已接入但尚未就绪')}
                      </p>
                    )}
                    <div className="plugin-overview-actions">
                      <NextLink step={{ path: PLUGIN_PAGES.center, labelKey: '前往安装管理' }} />
                    </div>
                    <details className="plugin-overview-details">
                      <summary>{t('安装详情')}</summary>
                      <dl className="plugin-overview-meta">
                        <div><dt>{t('审批修订')}</dt><dd>{install.revision}</dd></div>
                        <div><dt>{t('活动版本')}</dt><dd>{install.activeVersion ?? t('无')}</dd></div>
                        <div><dt>{t('已记录版本数')}</dt><dd>{install.versions.length}</dd></div>
                        {active && <div><dt>{t('校验结果')}</dt><dd>{active.verificationState || '—'} · {active.signatureState || '—'}</dd></div>}
                        {active && (
                          <div className="plugin-overview-wide">
                            <dt>{t('原包 SHA-256')}</dt>
                            <dd><code className="plugin-overview-hash">{active.archiveSha256 || '—'}</code></dd>
                          </div>
                        )}
                      </dl>
                    </details>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function AccountsSection({ accounts }: { accounts: Loaded<ProviderAccountRow[]> }): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-accounts-title" data-testid="overview-accounts">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-accounts-title">{t('供应渠道账号')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.accounts, labelKey: '前往账号' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('仅管理员管理的上游供应账号；凭据只留在服务端，页面不显示、不保存凭据。授权登录、续期、停用与撤销在账号页操作。')}
      </p>
      {accounts.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(accounts.kind === 'disabled' || accounts.kind === 'not_integrated' || accounts.kind === 'error') && (
        <FailureNotice failure={accounts} path={ENDPOINTS.accounts} />
      )}
      {accounts.kind === 'ready' && (
        accounts.value.length === 0
          ? <p>{t('暂无插件供应账号。')}</p>
          : <ul className="plugin-overview-list">
            {accounts.value.map(account => {
              const statusTone = account.status === 'active' ? 'success'
                : account.status === 'pending_login' ? 'warning'
                  : account.status === 'revoked' ? 'danger' : 'neutral';
              const dispatchReason = account.dispatch?.reason ?? 'unknown';
              const eligible = account.dispatch?.eligible === true;
              return (
                <li key={account.id} data-testid={`overview-account-${account.id}`}>
                  <div className="plugin-overview-row-main">
                    {account.provider && <PluginIcon pluginId={account.provider} size={20} />}
                    <strong>{account.provider || t('未知提供商')}</strong>
                    <span className="plugin-overview-muted"> {t('渠道')} <code>{account.channelId || '—'}</code></span>
                  </div>
                  <div className="plugin-overview-badges">
                    <Badge tone={statusTone}>{accountStatusLabel(account.status, t)}</Badge>
                    <Badge tone={eligible ? 'success' : 'warning'}>
                      {dispatchReasonLabel(dispatchReason, t)}
                    </Badge>
                    {account.credential && !account.credential.present && (
                      <Badge tone="neutral">{t('尚未保存凭据')}</Badge>
                    )}
                    {account.credential?.present && account.credential.expiresAtMs !== null
                      && account.credential.expiresAtMs <= Date.now() && (
                      <Badge tone="warning">{t('凭据已过期，需要续期')}</Badge>
                    )}
                  </div>
                  {!eligible && <div className="plugin-overview-actions"><NextLink step={nextStepForReason(dispatchReason)} /></div>}
                  <details className="plugin-overview-details">
                    <summary>{t('账号详情')}</summary>
                    <dl className="plugin-overview-meta">
                      <div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div>
                      <div><dt>{t('租户')}</dt><dd><code>{account.tenantId || '—'}</code></dd></div>
                      <div><dt>{t('账号修订 / 代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
                      <div><dt>{t('服务端凭据')}</dt><dd>{account.credential
                        ? account.credential.present ? t('已保存（仅服务端）') : t('未保存')
                        : t('未知')}</dd></div>
                    </dl>
                  </details>
                </li>
              );
            })}
          </ul>
      )}
    </section>
  );
}

function CheckinsSection({ checkins }: { checkins: Loaded<CheckinData> }): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-checkins-title" data-testid="overview-checkins">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-checkins-title">{t('上游签到')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.checkins, labelKey: '查看上游签到' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('上游插件签到与客户每日钱包签到完全分离；自动签到默认关闭，需在账号高级设置中显式开启。状态查询只是核对，不等于签到成功，也不会自动补签。')}
      </p>
      {checkins.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(checkins.kind === 'disabled' || checkins.kind === 'not_integrated' || checkins.kind === 'error') && (
        <FailureNotice failure={checkins} path={ENDPOINTS.checkins} />
      )}
      {checkins.kind === 'ready' && (
        <>
          <p className="plugin-overview-notice">
            {checkins.value.customerSeparate === true && <Badge tone="neutral">{t('与客户钱包签到分离')}</Badge>}{' '}
            {checkins.value.autoDefault === false && <Badge tone="neutral">{t('自动签到默认关闭')}</Badge>}{' '}
            {checkins.value.hostAvailable === false && <Badge tone="warning">{t('运行器未就绪：不会执行签到')}</Badge>}
          </p>
          {checkins.value.accounts.length === 0 ? <p>{t('暂无上游签到账号。')}</p> : (
            <ul className="plugin-overview-list">
              {checkins.value.accounts.map(account => {
                const state = account.capability?.state ?? 'unknown';
                const tone = state === 'supported' ? 'success' : state === 'unsupported' ? 'neutral' : 'warning';
                const latestTone = account.latest?.status === 'confirmed' ? 'success'
                  : account.latest?.status === 'rejected' ? 'danger'
                    : account.latest ? 'warning' : 'neutral';
                return (
                  <li key={account.accountId} data-testid={`overview-checkin-${account.accountId}`}>
                    <div className="plugin-overview-row-main">
                      {account.pluginId && <PluginIcon pluginId={account.pluginId} size={20} />}
                      <strong>{account.pluginId || t('未知插件')}</strong>
                      <span className="plugin-overview-muted"> {account.pluginVersion} · <code>{account.accountId}</code></span>
                    </div>
                    <div className="plugin-overview-badges">
                      <Badge tone={tone}>{checkinCapabilityStateLabel(state, t)}</Badge>
                      {account.capability?.reason && (
                        <span className="plugin-overview-muted">
                          {checkinCapabilityReasonLabel(account.capability.reason, t)}
                        </span>
                      )}
                      <Badge tone={account.plan?.autoEnabled ? 'info' : 'neutral'}>
                        {account.plan?.autoEnabled ? t('自动签到已开启') : t('自动签到关闭')}
                      </Badge>
                      {account.latest && (
                        <Badge tone={latestTone}>
                          {t('最近一次')}：{checkinOccurrenceLabel(account.latest.status, t)}
                        </Badge>
                      )}
                      {account.latest?.verification && (
                        <Badge tone="info">{checkinVerificationLabel(account.latest.verification, t)}</Badge>
                      )}
                    </div>
                    {state === 'unsupported' && (
                      <p className="plugin-overview-note">{t('此插件/账号未提供上游签到（不适用，不当作失败，也不阻塞推理）。')}</p>
                    )}
                    {state === 'unknown' && (
                      <p className="plugin-overview-note">{t('尚未确认是否支持签到；不会自动发起签到。')}</p>
                    )}
                    {state === 'supported' && !account.accountActive && (
                      <p className="plugin-overview-note">{t('账号当前未激活，签到不会执行。')}</p>
                    )}
                    <div className="plugin-overview-actions">
                      <NextLink step={{ path: `${PLUGIN_PAGES.checkins}?account=${encodeURIComponent(account.accountId)}`, labelKey: '查看此账号的上游签到' }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function CatalogDetail({ accountId, catalog }: { accountId: string; catalog: Loaded<CatalogRow> }): JSX.Element {
  const { t } = useTranslation();
  if (catalog.kind === 'loading') return <LoadingLine label={t('加载模型草稿…')} />;
  if (catalog.kind === 'disabled') {
    return <FailureNotice failure={catalog} path={ENDPOINTS.catalog(accountId)} />;
  }
  if (catalog.kind === 'not_integrated') {
    return <FailureNotice failure={catalog} path={ENDPOINTS.catalog(accountId)} />;
  }
  if (catalog.kind === 'error') {
    return <FailureNotice failure={catalog} path={ENDPOINTS.catalog(accountId)} />;
  }
  if (catalog.kind === 'deferred') {
    return <p className="plugin-overview-note">{t('仅读取前 32 个账号的模型草稿；其余账号请在模型审核页查看。')}</p>;
  }
  const row = catalog.value;
  const stateTone = row.state === 'approved' ? 'success' : row.state === 'revoked' ? 'danger'
    : row.state === 'draft' ? 'warning' : 'neutral';
  return (
    <div className="plugin-overview-catalog" data-testid={`overview-catalog-${accountId}`}>
      <div className="plugin-overview-badges">
        <Badge tone={stateTone}>{t('审核状态')}：{catalogStateLabel(row.state, t)}</Badge>
        {row.syncState && (
          <Badge tone={row.syncState === 'stale' ? 'warning' : 'neutral'}>
            {t('同步状态')}：{syncStateLabel(row.syncState, t)}
          </Badge>
        )}
        <Badge tone={row.published ? 'success' : 'neutral'}>
          {row.published ? t('已发布') : t('未发布 · 不进入客户模型列表或路由')}
        </Badge>
        <Badge tone={row.customerVisible ? 'success' : 'neutral'}>
          {row.customerVisible ? t('客户规则可见') : t('客户规则不可见')}
        </Badge>
        <Badge tone={row.routeEligible ? 'success' : 'warning'}>
          {row.routeEligible ? t('有模型可参与路由') : t('当前无可路由模型')}
        </Badge>
        {row.routeVersion !== null && <Badge tone="neutral">{t('路由快照 v{{version}}', { version: row.routeVersion })}</Badge>}
      </div>
      {row.syncState === 'stale' && (
        <p className="plugin-overview-note">{t('模型同步已过期，保留上次成功草稿但不视为最新；请重新同步或手工暂存。')}</p>
      )}
      {row.syncError && (
        <p className="plugin-overview-note">{t('模型同步失败：{{error}}', { error: syncErrorLabel(row.syncError, t) })}</p>
      )}
      {row.blockers.length > 0 && (
        <div>
          <p className="plugin-overview-label">{t('发布阻塞原因')}</p>
          <ul aria-label={t('发布阻塞原因')} className="plugin-overview-reasons">
            {row.blockers.map(reason => (
              <li key={reason}>
                {blockerLabel(reason, t)} <NextLink step={nextStepForReason(reason)} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {row.modelIds.length === 0 ? <p>{t('尚未暂存模型。')}</p> : (
        <details className="plugin-overview-details" open>
          <summary>{t('逐模型路由预演')}（{row.preflight.length}）</summary>
          {row.preflight.length === 0 ? <p>{t('后端未返回逐模型预演结果。')}</p> : (
            <ul aria-label={t('逐模型路由预演')} className="plugin-overview-preflight">
              {row.preflight.map(item => (
                <li key={item.modelId} data-testid={`overview-preflight-${accountId}-${item.modelId}`}>
                  <code>{item.modelId}</code>
                  <Badge tone={item.routeEligible ? 'success' : 'warning'}>
                    {item.routeEligible ? t('可参与路由') : routeReasonLabel(item.reason, t)}
                  </Badge>
                  <NextLink step={nextStepForReason(item.reason)} />
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      {row.publishedModels.length > 0 && (
        <p className="plugin-overview-note">
          {t('已发布模型：')} {row.publishedModels.join(', ')}
        </p>
      )}
    </div>
  );
}

function ModelsSection({ pre, catalogs }: {
  pre: Loaded<PreEnrollRow[]>;
  catalogs: Record<string, Loaded<CatalogRow>>;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-models-title" data-testid="overview-models">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-models-title">{t('模型管理')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.preEnrollments, labelKey: '前往模型审核' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('私有草稿按账号隔离；管理员审核模型、别名与账号绑定并显式发布后，才会进入客户模型列表或路由。草稿不会自动改定价、费率或客户列表。')}
      </p>
      {pre.kind === 'loading' && <SkeletonList rows={2} />}
      {(pre.kind === 'disabled' || pre.kind === 'not_integrated' || pre.kind === 'error') && (
        <FailureNotice failure={pre} path={ENDPOINTS.preEnrollments} />
      )}
      {pre.kind === 'ready' && (
        pre.value.length === 0 ? <p>{t('暂无账号预登记与模型草稿。')}</p> : (
          <ul className="plugin-overview-list">
            {pre.value.map(account => {
              const unreachable = account.status === 'revoked';
              return (
                <li key={account.id} data-testid={`overview-model-${account.id}`}>
                  <div className="plugin-overview-row-main">
                    {account.packageId && <PluginIcon pluginId={account.packageId} size={20} />}
                    <strong>{account.packageId} · {account.version}</strong>
                    <code className="plugin-overview-url">{account.id}</code>
                  </div>
                  <div className="plugin-overview-badges">
                    <Badge tone={unreachable ? 'danger' : 'neutral'}>
                      {unreachable ? t('已撤销') : t('已预登记 · 未启用')}
                    </Badge>
                  </div>
                  {unreachable
                    ? <p className="plugin-overview-note">{t('预登记已撤销，不能用于登录、同步或路由。')}</p>
                    : <CatalogDetail accountId={account.id} catalog={catalogs[account.id] ?? { kind: 'loading' }} />}
                  <div className="plugin-overview-actions">
                    <NextLink step={{ path: PLUGIN_PAGES.preEnrollments, labelKey: '前往模型审核' }} />
                    <NextLink step={{ path: PLUGIN_PAGES.models, labelKey: '查看模型管理' }} />
                  </div>
                </li>
              );
            })}
          </ul>
        )
      )}
    </section>
  );
}

function RoutingSection({ pre, catalogs }: {
  pre: Loaded<PreEnrollRow[]>;
  catalogs: Record<string, Loaded<CatalogRow>>;
}): JSX.Element {
  const { t } = useTranslation();
  const rows: Array<{ accountId: string; modelId: string; eligible: boolean; reason: string }> = [];
  const customerVisible: string[] = [];
  if (pre.kind === 'ready') {
    for (const account of pre.value) {
      const catalog = catalogs[account.id];
      if (!catalog || catalog.kind !== 'ready') continue;
      if (catalog.value.customerVisible) {
        for (const model of catalog.value.publishedModels) {
          if (!customerVisible.includes(model)) customerVisible.push(model);
        }
      }
      if (account.status === 'revoked') continue;
      for (const item of catalog.value.preflight) {
        rows.push({ accountId: account.id, modelId: item.modelId, eligible: item.routeEligible, reason: item.reason });
      }
    }
  }
  const eligibleCount = rows.filter(row => row.eligible).length;
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-routing-title" data-testid="overview-routing">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-routing-title">{t('路由网络')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.routing, labelKey: '查看路由网络' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('路由预演与真实转发使用同一套资格判定；未发布的草稿不会进入客户模型列表或路由。被排除的原因都链接到能修复它的页面。')}
      </p>
      {pre.kind === 'ready' ? (
        <>
          <div className="plugin-overview-badges">
            <Badge tone={eligibleCount > 0 ? 'success' : 'neutral'}>{t('可路由模型')}：{eligibleCount}</Badge>
            <Badge tone={rows.length - eligibleCount > 0 ? 'warning' : 'neutral'}>
              {t('被排除模型')}：{rows.length - eligibleCount}
            </Badge>
            <Badge tone={customerVisible.length > 0 ? 'success' : 'neutral'}>
              {t('客户可见插件模型')}：{customerVisible.length}
            </Badge>
          </div>
          {rows.length === 0 ? (
            <p>{t('当前没有可核对的插件模型预演。请先完成账号模型同步、审核与发布。')}</p>
          ) : (
            <ul className="plugin-overview-list">
              {rows.map(row => (
                <li key={`${row.accountId}:${row.modelId}`} data-testid={`overview-route-${row.accountId}-${row.modelId}`}>
                  <div className="plugin-overview-row-main">
                    <code>{row.modelId}</code>
                    <span className="plugin-overview-muted"> · <code>{row.accountId}</code></span>
                  </div>
                  <Badge tone={row.eligible ? 'success' : 'warning'}>
                    {row.eligible ? t('可参与路由') : routeReasonLabel(row.reason, t)}
                  </Badge>
                  {!row.eligible && <div className="plugin-overview-actions"><NextLink step={nextStepForReason(row.reason)} /></div>}
                </li>
              ))}
            </ul>
          )}
          <p className="plugin-overview-note">
            {customerVisible.length === 0
              ? t('客户 API（/v1/models）与网页当前没有已发布的插件模型；未发布模型不会出现。')
              : `${t('客户 API 与网页可见的插件模型：')}${customerVisible.join(', ')}`}
          </p>
        </>
      ) : pre.kind === 'loading' ? (
        <LoadingLine label={t('加载中…')} />
      ) : (
        <p className="plugin-overview-note">{t('尚未读取到模型与账号数据，无法核对路由资格。')}</p>
      )}
      <p className="plugin-overview-note">
        {t('原生网关请求不查询插件目录或运行器；插件路由真实转发状态的验证以隔离环境端到端测试为准。')}
      </p>
    </section>
  );
}

function EvidenceSection({ locks }: { locks: Loaded<LockRow[]> }): JSX.Element {
  const { t } = useTranslation();
  const matrix = matrixJson as unknown as CompatibilityMatrix;
  const summary = summarizeMatrix(matrix.rows, matrix.evidence);
  return (
    <section className="plugin-overview-section" aria-labelledby="plugin-overview-evidence-title" data-testid="overview-evidence">
      <div className="plugin-overview-section-head">
        <h2 id="plugin-overview-evidence-title">{t('离线证据与兼容矩阵')}</h2>
        <NextLink step={{ path: PLUGIN_PAGES.compatibility, labelKey: '查看兼容矩阵' }} />
      </div>
      <p className="plugin-overview-hint">
        {t('来源固定记录、预览与回执都是离线证据，不是发布者认证、安装或运行授权；逐原包结果见兼容矩阵。')}
      </p>
      <div className="plugin-overview-badges" data-testid="overview-compat-summary">
        <Badge tone="neutral">{t('原包行数')}：{summary.total}</Badge>
        <Badge tone="success">{t('通过')}：{summary.passed}</Badge>
        <Badge tone="neutral">{t('不适用')}：{summary.notApplicable}</Badge>
        <Badge tone="warning">{t('未验证')}：{summary.unverified}</Badge>
        <Badge tone="danger">{t('阻塞')}：{summary.blocked}</Badge>
      </div>
      {locks.kind === 'loading' && <LoadingLine label={t('加载中…')} />}
      {(locks.kind === 'disabled' || locks.kind === 'not_integrated' || locks.kind === 'error') && (
        <FailureNotice failure={locks} path={ENDPOINTS.sourceLocks} />
      )}
      {locks.kind === 'ready' && (
        <>
          <p>
            {locks.value.length === 0
              ? t('尚未记录来源固定证据。')
              : t('已记录 {{count}} 条来源固定证据。', { count: locks.value.length })}
          </p>
          {locks.value.length > 0 && (
            <details className="plugin-overview-details">
              <summary>{t('来源固定记录')}</summary>
              <ul className="plugin-overview-list">
                {locks.value.map(lock => (
                  <li key={`${lock.id}:${lock.version}`}>
                    <strong>{lock.id} · {lock.version}</strong>{' '}
                    <code className="plugin-overview-hash">{lock.archiveSha256}</code>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function EndpointRow({ testId, label, path, state }: {
  testId: string;
  label: string;
  path: string;
  state: Loaded<unknown>;
}): JSX.Element {
  const { t } = useTranslation();
  const kind = state.kind;
  const text = kind === 'ready' || kind === 'disabled' || kind === 'not_integrated' || kind === 'error'
    ? resourceStateLabel(kind, t)
    : kind === 'deferred' ? t('部分账号未读取')
      : t('加载中…');
  return (
    <li data-testid={testId}>
      <span>{label}</span>{' '}
      <code>{path}</code>{' '}
      <Badge tone={kind === 'ready' ? 'success' : kind === 'disabled' ? 'warning'
        : kind === 'not_integrated' ? 'neutral' : kind === 'loading' || kind === 'deferred' ? 'neutral' : 'danger'}>
        {text}
      </Badge>
    </li>
  );
}

export default function PluginOverview(): JSX.Element {
  const { t } = useTranslation();
  const [reloadKey, setReloadKey] = useState(0);
  const [sources, setSources] = useState<Loaded<SourceRow[]>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Loaded<InstallsData>>({ kind: 'loading' });
  const [accounts, setAccounts] = useState<Loaded<ProviderAccountRow[]>>({ kind: 'loading' });
  const [checkins, setCheckins] = useState<Loaded<CheckinData>>({ kind: 'loading' });
  const [pre, setPre] = useState<Loaded<PreEnrollRow[]>>({ kind: 'loading' });
  const [catalogs, setCatalogs] = useState<Record<string, Loaded<CatalogRow>>>({});
  const [locks, setLocks] = useState<Loaded<LockRow[]>>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSources({ kind: 'loading' });
    setInstalls({ kind: 'loading' });
    setAccounts({ kind: 'loading' });
    setCheckins({ kind: 'loading' });
    setPre({ kind: 'loading' });
    setCatalogs({});
    setLocks({ kind: 'loading' });

    const track = <T,>(promise: Promise<Loaded<T>>, set: (value: Loaded<T>) => void) => {
      promise
        .then(value => { if (!signal.aborted) set(value); })
        .catch(() => { if (!signal.aborted) set({ kind: 'error' }); });
    };

    track(fetchResource(ENDPOINTS.sources, signal, parseSources), setSources);
    track(fetchResource(ENDPOINTS.installs, signal, parseInstalls), setInstalls);
    track(fetchResource(ENDPOINTS.accounts, signal, parseProviderAccounts), setAccounts);
    track(fetchResource(ENDPOINTS.checkins, signal, parseCheckins), setCheckins);
    track(fetchResource(ENDPOINTS.sourceLocks, signal, parseLocks), setLocks);

    fetchResource(ENDPOINTS.preEnrollments, signal, parsePreEnrollments)
      .then(result => {
        if (signal.aborted) return;
        setPre(result);
        if (result.kind !== 'ready') return;
        const active = result.value.filter(row => row.status !== 'revoked');
        if (active.length === 0) return;
        const firstBatch = active.slice(0, 32);
        const deferred = active.slice(32);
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
      .catch(() => { if (!signal.aborted) setPre({ kind: 'error' }); });

    return () => controller.abort();
  }, [reloadKey]);

  const loading = sources.kind === 'loading' || installs.kind === 'loading' || accounts.kind === 'loading'
    || checkins.kind === 'loading' || pre.kind === 'loading' || locks.kind === 'loading';

  const catalogStates = Object.values(catalogs);
  let catalogSummary: Loaded<unknown>;
  if (pre.kind === 'loading') {
    catalogSummary = { kind: 'loading' };
  } else if (pre.kind !== 'ready') {
    catalogSummary = pre;
  } else {
    const failed = catalogStates.find(state => state.kind !== 'ready');
    catalogSummary = failed ?? { kind: 'ready', value: null };
  }

  return (
    <div className="plugin-overview" data-testid="plugin-overview-page">
      <header className="plugin-overview-header">
        <div>
          <h1>{t('插件总览')}</h1>
          <p>{t('只读状态总览与证据；安装、启停与升级在插件页完成。')}</p>
        </div>
        <div className="plugin-overview-header-actions">
          <Button
            variant="outline"
            size="sm"
            loading={loading}
            onClick={() => setReloadKey(value => value + 1)}
          >
            {t('刷新状态')}
          </Button>
          <nav className="plugin-overview-nav" aria-label={t('插件页面导航')}>
            <Link to="/plugins">{t('前往插件页')}</Link>
          </nav>
        </div>
      </header>

      <Card className="plugin-overview-shortcuts">
        <h2>{t('下一步入口')}</h2>
        <ul>
          {PLUGIN_OVERVIEW_SHORTCUTS.map(item => (
            <li key={item.path}>
              <Link to={item.path} title={t(item.hintKey)}>{t(item.labelKey)}</Link>
            </li>
          ))}
        </ul>
      </Card>

      <PluginCenterSection sources={sources} installs={installs} />
      <AccountsSection accounts={accounts} />
      <CheckinsSection checkins={checkins} />
      <ModelsSection pre={pre} catalogs={catalogs} />
      <RoutingSection pre={pre} catalogs={catalogs} />
      <EvidenceSection locks={locks} />

      <details className="plugin-overview-section plugin-overview-sources" data-testid="overview-endpoints">
        <summary>{t('状态来源与接口')}</summary>
        <p className="plugin-overview-hint">
          {t('以下为页面实际读取的只读管理端点及其真实响应分类；503 表示部署未启用，404 表示后端未接入，均不当作空列表或已就绪。')}
        </p>
        <ul>
          <EndpointRow testId="overview-endpoint-sources" label={t('插件源')} path={ENDPOINTS.sources} state={sources} />
          <EndpointRow testId="overview-endpoint-installs" label={t('安装记录')} path={ENDPOINTS.installs} state={installs} />
          <EndpointRow testId="overview-endpoint-accounts" label={t('账号')} path={ENDPOINTS.accounts} state={accounts} />
          <EndpointRow testId="overview-endpoint-checkins" label={t('上游签到')} path={ENDPOINTS.checkins} state={checkins} />
          <EndpointRow testId="overview-endpoint-pre-enrollments" label={t('账号预登记')} path={ENDPOINTS.preEnrollments} state={pre} />
          <EndpointRow testId="overview-endpoint-catalogs" label={t('模型草稿')} path="/api/plugins/accounts/pre-enrollments/:id/catalog" state={catalogSummary} />
          <EndpointRow testId="overview-endpoint-source-locks" label={t('来源固定')} path={ENDPOINTS.sourceLocks} state={locks} />
        </ul>
      </details>
    </div>
  );
}

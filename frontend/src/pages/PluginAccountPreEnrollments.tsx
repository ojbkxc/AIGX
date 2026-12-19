import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Select, SkeletonList, Textarea } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { isSourceEvidence, listPluginSourceLocks, sameEvidence, type PluginSourceMatch } from '../api/pluginPreview';
import { syncErrorLabel } from '../lib/pluginStatus';
import './PluginAccountPreEnrollments.css';

const PATH = '/api/plugins/accounts/pre-enrollments';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Must match `src/plugin_package/account_registry.rs` catalog bounds. */
export const CATALOG_LIMITS = {
  models: 1024,
  modelIdBytes: 512,
  totalBytes: 256 * 1024,
  aliases: 1024,
  revision: 4096,
} as const;

type Account = {
  id: string;
  instance_id: string;
  revision: 1 | 2;
  status: 'pre_enrolled' | 'revoked';
  source_lock: PluginSourceMatch;
  runtime_authorized: false;
};

type Accounts = { kind: 'loading' | 'disabled' | 'error' } | { kind: 'ready'; accounts: Account[] };
type Sources = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; locks: PluginSourceMatch[] };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isAccount(value: unknown): value is Account {
  const row = object(value);
  return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
    typeof row.instance_id === 'string' && UUID.test(row.instance_id) &&
    ((row.status === 'pre_enrolled' && row.revision === 1) || (row.status === 'revoked' && row.revision === 2)) &&
    row.runtime_authorized === false && isSourceEvidence(row.source_lock);
}

function status(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function request(signal: AbortSignal, path = PATH, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(path, {
    method,
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Registry request failed'), { status: response.status });
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid registry response');
  return data;
}

const PUBLICATION_BLOCKER_TEXT = {
  not_staged: '尚未暂存模型',
  model_not_approved: '模型尚未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少已审核的模型别名绑定',
  account_binding_missing: '缺少账号绑定审核',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  runner_unavailable: '隔离执行器尚未就绪',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '共享授权存储尚未接入',
} as const;
type PublicationBlocker = keyof typeof PUBLICATION_BLOCKER_TEXT;

const ROUTE_REASON_TEXT = {
  eligible: '可参与路由',
  account_revoked: '账号已撤销',
  account_missing: '账号不存在',
  not_staged: '尚未暂存模型',
  model_not_approved: '模型未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少别名绑定',
  account_binding_missing: '缺少账号绑定审核',
  account_binding_mismatch: '账号绑定不一致',
  publication_blocked: '发布条件未就绪',
  publication_stale: '发布快照已失效',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  runner_unavailable: '隔离执行器尚未就绪',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '尚未配置可用路由渠道',
  channel_account_disabled: '路由渠道中的账号已停用',
  route_version_changed: '路由版本已变化',
  route_binding_changed: '路由绑定已变化',
  route_changed: '路由已变化',
  route_corrupt: '路由配置损坏',
} as const;
type RouteReason = keyof typeof ROUTE_REASON_TEXT;

const CATALOG_STATE_TEXT = {
  not_staged: '尚未暂存',
  draft: '草稿',
  approved: '已审核',
  revoked: '已撤回',
} as const;
type CatalogState = keyof typeof CATALOG_STATE_TEXT;

const SYNC_STATE_TEXT = {
  manual: '手工暂存',
  fresh: '同步最新',
  stale: '同步已过期',
} as const;
type SyncState = keyof typeof SYNC_STATE_TEXT;

type AliasBinding = { alias: string; model_id: string };
type Preflight = { model_id: string; route_eligible: boolean; reason: RouteReason };
type PublishedModel = { public_model: string; model_id: string; account_id: string };
type Catalog = {
  revision: number;
  ids: string[];
  state: CatalogState;
  approvedIds: string[];
  approvedAliases: AliasBinding[];
  origin: 'manual_staging' | 'plugin_sync';
  syncState: SyncState;
  syncError: string | null;
  preflight: Preflight[];
  blockers: PublicationBlocker[];
  published: boolean;
  customerVisible: boolean;
  routeEligible: boolean;
  routeVersion: number;
  publishedModels: PublishedModel[];
};

export function readPublicationBlockers(value: unknown): PublicationBlocker[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((reason): reason is PublicationBlocker =>
    typeof reason === 'string' && Object.prototype.hasOwnProperty.call(PUBLICATION_BLOCKER_TEXT, reason)))];
}
const modelBytes = new TextEncoder();

export function validIds(ids: string[]): boolean {
  if (ids.length > CATALOG_LIMITS.models || new Set(ids).size !== ids.length) return false;
  let total = 0;
  return ids.every(id => {
    const length = modelBytes.encode(id).length;
    total += length;
    return length > 0 && length <= CATALOG_LIMITS.modelIdBytes && total <= CATALOG_LIMITS.totalBytes && id.trim() === id &&
      !Array.from(id).some(ch => {
        const n = ch.charCodeAt(0);
        return n < 32 || (n >= 127 && n <= 159);
      });
  });
}

function isAliasBinding(value: unknown): value is AliasBinding {
  const row = object(value);
  return !!row && typeof row.alias === 'string' && typeof row.model_id === 'string' &&
    validIds([row.alias]) && validIds([row.model_id]);
}

function isPreflight(value: unknown): value is Preflight {
  const row = object(value);
  return !!row && typeof row.model_id === 'string' && typeof row.route_eligible === 'boolean' &&
    typeof row.reason === 'string' && Object.prototype.hasOwnProperty.call(ROUTE_REASON_TEXT, row.reason);
}

function isPublishedModel(value: unknown): value is PublishedModel {
  const row = object(value);
  return !!row && typeof row.public_model === 'string' && typeof row.model_id === 'string' &&
    typeof row.account_id === 'string';
}

function formatAliases(aliases: AliasBinding[]): string {
  return aliases.map(binding => `${binding.alias} => ${binding.model_id}`).join('\n');
}

export function parseAliasLines(input: string): { aliases: AliasBinding[]; valid: boolean } {
  const lines = input.split('\n').map(line => line.trim()).filter(line => line !== '');
  if (lines.length === 0 || lines.length > CATALOG_LIMITS.aliases) return { aliases: [], valid: false };
  const aliases: AliasBinding[] = [];
  const seen = new Set<string>();
  let aliasBytes = 0;
  for (const line of lines) {
    const parts = line.split('=>');
    if (parts.length !== 2) return { aliases: [], valid: false };
    const alias = parts[0].trim();
    const model_id = parts[1].trim();
    if (!validIds([alias]) || !validIds([model_id])) return { aliases: [], valid: false };
    aliasBytes += modelBytes.encode(alias).length;
    if (aliasBytes > CATALOG_LIMITS.totalBytes) return { aliases: [], valid: false };
    const lower = alias.toLowerCase();
    if (seen.has(lower)) return { aliases: [], valid: false };
    seen.add(lower);
    aliases.push({ alias, model_id });
  }
  return { aliases, valid: true };
}

function readCatalog(data: Record<string, unknown>, account: Account): Catalog {
  const row = object(data.catalog);
  if (!row || row.instance_id !== account.instance_id || row.account_id !== account.id ||
      row.account_revision !== account.revision ||
      !isSourceEvidence(row.source_lock) || !sameEvidence(row.source_lock, account.source_lock) ||
      (row.origin !== 'manual_staging' && row.origin !== 'plugin_sync') ||
      typeof row.catalog_revision !== 'number' || !Number.isInteger(row.catalog_revision) ||
      row.catalog_revision < 0 || row.catalog_revision > CATALOG_LIMITS.revision || !Array.isArray(row.model_ids) ||
      !row.model_ids.every((id): id is string => typeof id === 'string') || !validIds(row.model_ids) ||
      (row.catalog_revision === 0 && row.model_ids.length !== 0) ||
      typeof row.state !== 'string' || !Object.prototype.hasOwnProperty.call(CATALOG_STATE_TEXT, row.state) ||
      typeof row.sync_state !== 'string' || !Object.prototype.hasOwnProperty.call(SYNC_STATE_TEXT, row.sync_state) ||
      (row.sync_error !== null && (typeof row.sync_error !== 'string' || row.sync_error.length > 64)) ||
      typeof row.published !== 'boolean' || typeof row.customer_visible !== 'boolean' ||
      typeof row.route_eligible !== 'boolean' ||
      typeof row.route_version !== 'number' || !Number.isInteger(row.route_version) || row.route_version < 0 ||
      !Array.isArray(row.approved_model_ids) || !row.approved_model_ids.every((id): id is string => typeof id === 'string') ||
      !Array.isArray(row.approved_aliases) || row.approved_aliases.length > CATALOG_LIMITS.aliases ||
      !row.approved_aliases.every(isAliasBinding) ||
      !Array.isArray(row.route_preflight) || !row.route_preflight.every(isPreflight) ||
      !Array.isArray(row.published_models) || !row.published_models.every(isPublishedModel) ||
      !row.published_models.every(model => model.account_id === account.id)) {
    throw new Error('Invalid manual catalog receipt');
  }
  return {
    revision: row.catalog_revision,
    ids: row.model_ids,
    state: row.state as CatalogState,
    approvedIds: row.approved_model_ids,
    approvedAliases: row.approved_aliases,
    origin: row.origin,
    syncState: row.sync_state as SyncState,
    syncError: row.sync_error as string | null,
    preflight: row.route_preflight,
    blockers: readPublicationBlockers(row.publication_blockers),
    published: row.published,
    customerVisible: row.customer_visible,
    routeEligible: row.route_eligible,
    routeVersion: row.route_version,
    publishedModels: row.published_models,
  };
}

function AccountCatalogEditor({ account, disabled, onGone }: {
  account: Account; disabled: boolean; onGone: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Catalog | null>(null);
  const [input, setInput] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [aliasInput, setAliasInput] = useState('');
  const [bindConfirmed, setBindConfirmed] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const path = `${PATH}/${encodeURIComponent(account.id)}/catalog`;

  useEffect(() => () => inflight.current?.abort(), []);

  const applyCatalog = (saved: Catalog) => {
    setDraft(saved);
    setInput(saved.ids.join('\n'));
    setSelected(saved.approvedIds.length > 0 ? saved.approvedIds : saved.ids);
    setAliasInput(formatAliases(saved.approvedAliases.length > 0 ? saved.approvedAliases
      : saved.ids.map(id => ({ alias: id, model_id: id }))));
    setBindConfirmed(false);
  };

  const load = async (signal: AbortSignal) => {
    setDraft(null);
    setFailed(false);
    try {
      const found = readCatalog(await request(signal, path), account);
      if (!signal.aborted) applyCatalog(found);
    } catch (error) {
      if (signal.aborted) return;
      if (status(error) === 404 || status(error) === 409 || status(error) === 503) onGone();
      else setFailed(true);
    }
  };

  const run = (action: (signal: AbortSignal) => Promise<void>) => {
    if (inflight.current) return;
    const active = new AbortController();
    inflight.current = active;
    setBusy(true);
    void action(active.signal).finally(() => {
      if (inflight.current === active) {
        inflight.current = null;
        setBusy(false);
      }
    });
  };

  const toggle = () => {
    if (open) {
      inflight.current?.abort();
      inflight.current = null;
      setBusy(false);
      setOpen(false);
      return;
    }
    setNotice('');
    setOpen(true);
    run(load);
  };

  const ids = input === '' ? [] : input.split('\n');
  const valid = validIds(ids);
  const changed = draft !== null && input !== draft.ids.join('\n');
  const save = () => {
    if (!draft || !valid || !changed || draft.revision >= CATALOG_LIMITS.revision) return;
    run(async signal => {
      setNotice('');
      try {
        const saved = readCatalog(await request(signal, path, {
          expected_account_revision: account.revision,
          expected_catalog_revision: draft.revision,
          model_ids: ids,
        }, 'PUT'), account);
        if (saved.revision !== draft.revision + 1 || !ids.every((id, i) => saved.ids[i] === id) ||
            saved.ids.length !== ids.length) throw new Error('Mismatched saved manual catalog');
        if (signal.aborted) return;
        applyCatalog(saved);
        setNotice(t('模型草稿已保存，仍未发布。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409
          ? t('草稿版本已变化；本次未保存，请核对草稿。')
          : t('无法确认操作结果，请先核对列表再试。'));
        await load(signal);
      }
    });
  };

  const changeReview = (
    action: 'approve' | 'publish' | 'unpublish' | 'revoke',
    extra: Record<string, unknown>,
    message: string,
  ) => {
    if (!draft || busy || disabled) return;
    run(async signal => {
      setNotice('');
      try {
        const saved = readCatalog(await request(signal, path, {
          expected_account_revision: account.revision,
          expected_catalog_revision: draft.revision,
          action,
          ...extra,
        }), account);
        if (signal.aborted) return;
        applyCatalog(saved);
        setNotice(t(message));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409
          ? t('草稿版本或状态已变化；本次未保存，请核对草稿。')
          : t('无法确认操作结果，请先核对列表再试。'));
        await load(signal);
      }
    });
  };

  const toggleSelected = (id: string, checked: boolean) => {
    setSelected(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return draft ? draft.ids.filter(item => next.has(item)) : [...next];
    });
  };
  const orderedSelected = draft ? draft.ids.filter(id => selected.includes(id)) : [];
  const parsedAliases = parseAliasLines(aliasInput);
  const aliasesValid = parsedAliases.valid &&
    parsedAliases.aliases.every(binding => orderedSelected.includes(binding.model_id));
  const canApprove = !!draft && !busy && !disabled && orderedSelected.length > 0 && aliasesValid &&
    bindConfirmed && draft.revision < CATALOG_LIMITS.revision;
  const canPublish = !!draft && !busy && !disabled && draft.state === 'approved' &&
    draft.blockers.length === 0 && !draft.published && draft.revision < CATALOG_LIMITS.revision;
  const canUnpublish = !!draft && !busy && !disabled && draft.published;
  const canRevoke = !!draft && !busy && !disabled && draft.state === 'approved';

  const approve = () => {
    if (!draft || !canApprove) return;
    changeReview('approve', {
      model_ids: orderedSelected,
      aliases: parsedAliases.aliases,
      account_id: account.id,
    }, '审核已保存，仍需发布后才可路由。');
  };
  const publish = () => changeReview('publish', {}, '已发布路由快照，客户模型列表仍受定价与分组规则约束。');
  const validate = () => {
    if (!draft || busy || disabled || draft.state !== 'approved') return;
    run(async signal => {
      setNotice('');
      try {
        const saved = readCatalog(await request(signal, `${path}/validate`, {
          expected_account_revision: account.revision,
          expected_catalog_revision: draft.revision,
        }), account);
        if (signal.aborted) return;
        applyCatalog(saved);
        setNotice(t('运行验收已记录。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409
          ? t('草稿版本已变化；本次未记录验收，请核对草稿。')
          : t('无法完成运行验收，请检查隔离执行器。'));
        await load(signal);
      }
    });
  };
  const unpublish = () => changeReview('unpublish', {}, '已下架该账号的模型发布快照。');
  const revokeReview = () => changeReview('revoke', {}, '已撤回审核。');

  return <>
    <Button variant="outline" size="sm" disabled={disabled} aria-expanded={open} onClick={toggle}>
      {open ? t('收起模型草稿') : t('模型草稿')}
    </Button>
    {open && <section className="plugin-account-catalog" aria-label={t('模型草稿')}>
      <p>{t('模型草稿只写入私有目录；管理员审核模型、别名与账号绑定并发布后，才会进入客户模型列表或路由。')}</p>
      <p>{t('修改草稿、重新同步或重新审核都会使已有发布快照失效，需重新发布。')}</p>
      {draft && <dl className="plugin-account-catalog-status">
        <div><dt>{t('草稿审核状态')}</dt><dd>{t(CATALOG_STATE_TEXT[draft.state])}</dd></div>
        <div><dt>{t('模型同步状态')}</dt><dd>{t(SYNC_STATE_TEXT[draft.syncState])}{draft.syncError ? ` (${syncErrorLabel(draft.syncError, t)})` : ''}</dd></div>
        <div><dt>{t('路由快照版本')}</dt><dd>{draft.routeVersion}</dd></div>
        <div><dt>{t('已发布模型')}</dt><dd>{draft.publishedModels.length === 0
          ? t('无') : draft.publishedModels.map(model => model.public_model).join(', ')}</dd></div>
      </dl>}
      {draft && draft.preflight.length > 0 && <ul aria-label={t('逐模型路由预演')} className="plugin-account-preflight">
        {draft.preflight.map(row => <li key={row.model_id}>
          <code>{row.model_id}</code> — {row.route_eligible ? t('可参与路由') : t(ROUTE_REASON_TEXT[row.reason])}
        </li>)}
      </ul>}
      {draft && draft.blockers.length > 0 && <ul aria-label={t('发布阻塞原因')} className="list-disc ps-5">
        {draft.blockers.map(reason => <li key={reason}>{t(PUBLICATION_BLOCKER_TEXT[reason])}</li>)}
      </ul>}
      <p role="status">{notice}</p>
      {busy && !draft && <SkeletonList rows={1} />}
      {failed && <>
        <p role="alert">{t('无法读取模型草稿。')}</p>
        <Button variant="outline" size="sm" disabled={busy || disabled} onClick={() => { setNotice(''); run(load); }}>
          {t('重新读取草稿')}
        </Button>
      </>}
      {draft && <>
        <Textarea
          label={t('模型标识（每行一个）')}
          hint={t('区分大小写，不要留空行或首尾空白；清空文本可清空草稿。')}
          error={valid ? undefined : t('模型标识无效：最多 1024 个，不能重复，每个最多 512 字节，合计最多 262144 字节（256 KiB）。')}
          value={input}
          disabled={busy || disabled || draft.revision >= CATALOG_LIMITS.revision}
          onChange={event => setInput(event.target.value)}
          rows={4}
          spellCheck={false}
        />
        {draft.revision >= CATALOG_LIMITS.revision && <p>{t('此账号的模型草稿已达到可修改次数上限。')}</p>}
        <Button size="sm" loading={busy} disabled={disabled || !valid || !changed || draft.revision >= CATALOG_LIMITS.revision} onClick={save}>
          {t('保存模型草稿')}
        </Button>
        {draft.ids.length > 0 && <fieldset className="plugin-account-review">
          <legend>{t('审核模型、别名与账号绑定')}</legend>
          <p>{t('选择允许的模型并填写公开别名（每行“公开别名 => 模型标识”）。')}</p>
          <div className="plugin-account-model-choices">
            {draft.ids.map(id => <label key={id} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={selected.includes(id)}
                disabled={busy || disabled}
                onChange={event => toggleSelected(id, event.target.checked)}
              />
              <code>{id}</code>
            </label>)}
          </div>
          <Textarea
            label={t('模型别名绑定（每行：公开别名 => 模型标识）')}
            hint={t('公开别名区分大小写且不能重复；每个别名必须绑定到已选模型。')}
            error={aliasInput.trim() !== '' && !aliasesValid
              ? t('别名绑定无效：请检查格式、重复别名或未选中的模型。') : undefined}
            value={aliasInput}
            disabled={busy || disabled || draft.revision >= CATALOG_LIMITS.revision}
            onChange={event => setAliasInput(event.target.value)}
            rows={3}
            spellCheck={false}
          />
          <label className="inline-flex items-start gap-1">
            <input
              type="checkbox"
              checked={bindConfirmed}
              disabled={busy || disabled}
              onChange={event => setBindConfirmed(event.target.checked)}
            />
            <span>{t('我已审核模型、别名与此账号绑定：')}<code>{account.id}</code></span>
          </label>
          <div className="plugin-account-actions">
            <Button size="sm" loading={busy} disabled={!canApprove} onClick={approve}>{t('保存审核')}</Button>
            <Button variant="outline" size="sm" loading={busy} disabled={busy || disabled || draft.state !== 'approved' || draft.revision >= CATALOG_LIMITS.revision} onClick={validate}>{t('运行验收')}</Button>
            <Button size="sm" disabled={!canPublish} onClick={publish}>{t('发布模型')}</Button>
            <Button variant="outline" size="sm" disabled={!canUnpublish} onClick={unpublish}>{t('下架模型')}</Button>
            <Button variant="outline" size="sm" disabled={!canRevoke} onClick={revokeReview}>{t('撤回审核')}</Button>
          </div>
        </fieldset>}
      </>}
    </section>}
  </>;
}

type NetworkAccount = {
  account_id: string; role: 'primary' | 'backup'; priority: number; weight: number;
  available: boolean; account_status: string; reason: string | null;
};
type NetworkChannel = {
  channel_id: string; name: string; mode: 'ordinary' | 'single_key' | 'upstream_managed';
  revision: number; accounts: NetworkAccount[];
};
type NetworkCandidate = {
  public_model: string; model_id: string; account_id: string; plugin_id: string;
  plugin_version: string; target: string; catalog_revision: number; route_version: number;
  channel_id: string | null; channel_name: string | null;
  mode: 'ordinary' | 'single_key' | 'upstream_managed' | null;
  role: 'primary' | 'backup' | null; priority: number | null; weight: number | null;
  eligible: boolean; reason: string;
};
type RouteNetwork = {
  route_version: number; runner_ready: boolean; channels: NetworkChannel[];
  models: Array<{ public_model: string; candidates: NetworkCandidate[] }>;
};

const MODE_TEXT = {
  ordinary: '普通多账号（首字/工具前可切换）',
  single_key: '单键原地重试',
  upstream_managed: '上游托管（不叠加重试）',
} as const;

export function routeReasonText(reason: string): string {
  if (Object.prototype.hasOwnProperty.call(ROUTE_REASON_TEXT, reason)) {
    return ROUTE_REASON_TEXT[reason as RouteReason];
  }
  if (Object.prototype.hasOwnProperty.call(PUBLICATION_BLOCKER_TEXT, reason)) {
    return PUBLICATION_BLOCKER_TEXT[reason as PublicationBlocker];
  }
  return '不可用';
}

function readNetwork(value: unknown): RouteNetwork {
  const row = object(value);
  const network = object(row?.network ?? value);
  if (!network || typeof network.route_version !== 'number' || typeof network.runner_ready !== 'boolean' ||
      !Array.isArray(network.channels) || !Array.isArray(network.models)) {
    throw new Error('Invalid route network');
  }
  const channels = network.channels.map(item => {
    const channel = object(item);
    if (!channel || typeof channel.channel_id !== 'string' || typeof channel.name !== 'string' ||
        typeof channel.mode !== 'string' || typeof channel.revision !== 'number' ||
        !Array.isArray(channel.accounts)) throw new Error('Invalid route channel');
    return {
      channel_id: channel.channel_id, name: channel.name,
      mode: channel.mode as NetworkChannel['mode'], revision: channel.revision,
      accounts: channel.accounts.map(entry => {
        const account = object(entry);
        if (!account || typeof account.account_id !== 'string' || typeof account.role !== 'string' ||
            typeof account.priority !== 'number' || typeof account.weight !== 'number' ||
            typeof account.available !== 'boolean' || typeof account.account_status !== 'string' ||
            (account.reason !== null && typeof account.reason !== 'string')) {
          throw new Error('Invalid route channel account');
        }
        return {
          account_id: account.account_id, role: account.role as NetworkAccount['role'],
          priority: account.priority, weight: account.weight, available: account.available,
          account_status: account.account_status, reason: account.reason,
        };
      }),
    };
  });
  const models = network.models.map(item => {
    const model = object(item);
    if (!model || typeof model.public_model !== 'string' || !Array.isArray(model.candidates)) {
      throw new Error('Invalid route model');
    }
    return {
      public_model: model.public_model,
      candidates: model.candidates.map(entry => {
        const candidate = object(entry);
        if (!candidate || typeof candidate.public_model !== 'string' || typeof candidate.model_id !== 'string' ||
            typeof candidate.account_id !== 'string' || typeof candidate.plugin_id !== 'string' ||
            typeof candidate.plugin_version !== 'string' || typeof candidate.eligible !== 'boolean' ||
            typeof candidate.reason !== 'string') {
          throw new Error('Invalid route candidate');
        }
        return candidate as unknown as NetworkCandidate;
      }),
    };
  });
  return {
    route_version: network.route_version,
    runner_ready: network.runner_ready,
    channels,
    models,
  };
}

type AccountLine = {
  account_id: string; role: 'primary' | 'backup'; priority: number; weight: number; available: boolean;
};

function parseAccountLines(input: string): AccountLine[] | null {
  const lines = input.split('\n').map(line => line.trim()).filter(line => line !== '');
  if (lines.length === 0 || lines.length > 64) return null;
  const accounts: AccountLine[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const parts = line.split(',').map(part => part.trim());
    if (parts.length !== 5) return null;
    const [account_id, role, priorityText, weightText, availableText] = parts;
    if (!UUID.test(account_id) || seen.has(account_id)) return null;
    if (role !== 'primary' && role !== 'backup') return null;
    const priority = Number(priorityText);
    const weight = Number(weightText);
    if (!Number.isInteger(priority) || Math.abs(priority) > 1_000_000) return null;
    if (!Number.isInteger(weight) || weight < 1 || weight > 1000) return null;
    if (availableText !== 'true' && availableText !== 'false') return null;
    seen.add(account_id);
    accounts.push({
      account_id, role, priority, weight, available: availableText === 'true',
    });
  }
  return accounts;
}

function RouteNetworkPanel(): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [network, setNetwork] = useState<RouteNetwork | null>(null);
  const [notice, setNotice] = useState('');
  const [channelId, setChannelId] = useState('');
  const [name, setName] = useState('');
  const [mode, setMode] = useState<NetworkChannel['mode']>('ordinary');
  const [expectedRevision, setExpectedRevision] = useState(0);
  const [accountsInput, setAccountsInput] = useState('');

  const load = async () => {
    setBusy(true);
    setNotice('');
    try {
      const data = await request(new AbortController().signal, '/api/plugins/route-network');
      setNetwork(readNetwork(data));
    } catch {
      setNotice(t('无法读取路由网络。'));
    } finally {
      setBusy(false);
    }
  };

  const editChannel = (channel: NetworkChannel) => {
    setChannelId(channel.channel_id);
    setName(channel.name);
    setMode(channel.mode);
    setExpectedRevision(channel.revision);
    setAccountsInput(channel.accounts.map(account =>
      `${account.account_id}, ${account.role}, ${account.priority}, ${account.weight}, ${account.available}`).join('\n'));
  };

  const save = async () => {
    const accounts = parseAccountLines(accountsInput);
    const id = channelId.trim();
    if (!id || !/^[A-Za-z0-9_.-]{1,64}$/.test(id) || !name.trim() || name.trim().length > 128 || !accounts) {
      setNotice(t('路由渠道配置无效：请检查渠道标识、名称与账号行。'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const data = await request(new AbortController().signal,
        `/api/plugins/route-channels/${encodeURIComponent(id)}`,
        { expected_revision: expectedRevision, name: name.trim(), mode, accounts }, 'PUT');
      setNetwork(readNetwork(data));
      setNotice(t('路由渠道已保存。'));
    } catch {
      setNotice(t('无法保存路由渠道配置，请核对版本与账号。'));
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => {
    setOpen(previous => !previous);
    if (!open && !network) void load();
  };

  return <>
    <Button variant="outline" size="sm" disabled={busy} aria-expanded={open} onClick={toggle}>
      {open ? t('收起路由网络') : t('路由网络')}
    </Button>
    {open && <section className="plugin-route-network" aria-label={t('路由网络')}>
      <p>{t('已批准且通过运行验收的模型按渠道主备、优先级与权重顺序派发；撤销、停用或下架会立即阻断新派发。')}</p>
      <div className="plugin-account-actions">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load()}>{t('刷新路由网络')}</Button>
      </div>
      <div role="status" aria-live="polite">{notice}</div>
      {network && <>
        <dl className="plugin-account-catalog-status">
          <div><dt>{t('路由快照版本')}</dt><dd>{network.route_version}</dd></div>
          <div><dt>{t('隔离执行器')}</dt><dd>{network.runner_ready ? t('已就绪') : t('未就绪')}</dd></div>
        </dl>
        <h3>{t('路由渠道与账号')}</h3>
        {network.channels.length === 0 ? <p>{t('尚未配置路由渠道。')}</p> : (
          <ul className="plugin-route-list">
            {network.channels.map(channel => <li key={channel.channel_id}>
              <strong>{channel.name}</strong> <code>{channel.channel_id}</code> · {t(MODE_TEXT[channel.mode])} · {t('版本')} {channel.revision}
              <Button variant="outline" size="sm" disabled={busy} onClick={() => editChannel(channel)}>{t('编辑该渠道')}</Button>
              <ul>
                {channel.accounts.map(account => <li key={account.account_id}>
                  <code>{account.account_id}</code> · {account.role === 'primary' ? t('主') : t('备')} · {t('优先级')} {account.priority} · {t('权重')} {account.weight} · {account.available ? t('可用') : t('停用')} · {account.reason ? t(routeReasonText(account.reason)) : t('就绪')}
                </li>)}
              </ul>
            </li>)}
          </ul>
        )}
        <h3>{t('逐模型候选与排除原因')}</h3>
        {network.models.length === 0 ? <p>{t('暂无已审核模型。')}</p> : (
          <ul className="plugin-route-list" aria-label={t('逐模型候选')}>
            {network.models.map(model => <li key={model.public_model}>
              <strong>{model.public_model}</strong>
              <ul>
                {model.candidates.map(candidate => <li key={`${candidate.account_id}:${candidate.model_id}`}>
                  <code>{candidate.model_id}</code> · <code>{candidate.account_id}</code>
                  {candidate.channel_name ? ` · ${candidate.channel_name}` : ''}
                  {candidate.role ? ` · ${candidate.role === 'primary' ? t('主') : t('备')}/${candidate.priority}/${candidate.weight}` : ''}
                  {' · '}{t('插件')} {candidate.plugin_id}@{candidate.plugin_version}
                  {' · '}{candidate.eligible ? t('可参与路由') : t(routeReasonText(candidate.reason))}
                </li>)}
              </ul>
            </li>)}
          </ul>
        )}
      </>}
      <fieldset className="plugin-route-editor">
        <legend>{t('配置路由渠道')}</legend>
        <label>{t('渠道标识')}
          <input value={channelId} disabled={busy} onChange={event => setChannelId(event.target.value)} spellCheck={false} />
        </label>
        <label>{t('渠道名称')}
          <input value={name} disabled={busy} onChange={event => setName(event.target.value)} spellCheck={false} />
        </label>
        <Select label={t('路由模式')} value={mode} disabled={busy} onChange={event => setMode(event.target.value as NetworkChannel['mode'])}>
          <option value="ordinary">{t(MODE_TEXT.ordinary)}</option>
          <option value="single_key">{t(MODE_TEXT.single_key)}</option>
          <option value="upstream_managed">{t(MODE_TEXT.upstream_managed)}</option>
        </Select>
        <label>{t('配置版本（新建填 0）')}
          <input type="number" min={0} value={expectedRevision} disabled={busy} onChange={event => setExpectedRevision(Number(event.target.value))} />
        </label>
        <Textarea
          label={t('账号配置（每行：账号ID, primary或backup, 优先级, 权重, 是否可用）')}
          hint={t('例如：00000000-0000-4000-8000-000000000001, primary, 10, 1, true')}
          value={accountsInput}
          disabled={busy}
          onChange={event => setAccountsInput(event.target.value)}
          rows={4}
          spellCheck={false}
        />
        <Button size="sm" loading={busy} disabled={busy} onClick={() => void save()}>{t('保存路由渠道')}</Button>
      </fieldset>
    </section>}
  </>;
}

export default function PluginAccountPreEnrollments(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Accounts>({ kind: 'loading' });
  const [sources, setSources] = useState<Sources>({ kind: 'idle' });
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const refreshed = useRef(0);
  const sourceGeneration = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(async (signal: AbortSignal) => {
    const generation = ++refreshed.current;
    setState({ kind: 'loading' });
    try {
      const { accounts } = await request(signal);
      if (!Array.isArray(accounts) || accounts.length > 128 || !accounts.every(isAccount) ||
          new Set(accounts.map(row => row.id)).size !== accounts.length ||
          new Set(accounts.map(row => row.instance_id)).size > 1) throw new Error('Invalid registry accounts');
      if (!signal.aborted && generation === refreshed.current) setState({ kind: 'ready', accounts });
    } catch (error) {
      if (!signal.aborted && generation === refreshed.current) {
        setState({ kind: status(error) === 503 ? 'disabled' : 'error' });
      }
    }
  }, []);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void reload(active.signal);
    return () => { active.abort(); controller.current = null; };
  }, [reload]);

  const loadSources = async (signal = controller.current?.signal) => {
    if (!signal || signal.aborted) return;
    const generation = ++sourceGeneration.current;
    setSources({ kind: 'loading' });
    setSelected('');
    try {
      const locks = await listPluginSourceLocks(signal);
      if (!signal.aborted && generation === sourceGeneration.current) setSources({ kind: 'ready', locks });
    } catch {
      if (!signal.aborted && generation === sourceGeneration.current) setSources({ kind: 'error' });
    }
  };

  const lock = sources.kind === 'ready' && selected !== '' ? sources.locks[Number(selected)] : undefined;

  const mutate = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    try { await action(signal); }
    finally {
      working.current = false;
      if (!signal.aborted) setPending(false);
    }
  };

  const create = () => {
    if (!lock) return;
    void mutate(async signal => {
      try {
        const { account } = await request(signal, PATH, lock);
        if (!isAccount(account) || account.status !== 'pre_enrolled' || !sameEvidence(account.source_lock, lock)) {
          throw new Error('Invalid creation receipt');
        }
        if (signal.aborted) return;
        setSelected('');
        setNotice(t('预登记已保存，未获得运行权限。'));
        await reload(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (status(error) === 422) {
          setNotice(t('来源记录已变化，请重新选择。'));
          await loadSources(signal);
        } else {
          setNotice(status(error) === 409
            ? t('无法新增预登记，请核对列表。')
            : t('无法确认操作结果，请先核对列表再试。'));
          await reload(signal);
        }
      }
    });
  };

  const confirmRevoke = (account: Account) => setConfirm({
    title: t('撤销预登记'),
    message: (
      <>
        <p>{t('撤销后，此记录不能恢复。此操作不会联系上游。')}</p>
        <strong>{account.source_lock.id} · {account.source_lock.version}</strong>
        <br />
        <code>{account.id}</code>
      </>
    ),
    confirmText: t('撤销预登记'), danger: true,
    onConfirm: () => mutate(async signal => {
      try {
        const { account: result } = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/revoke`, { expected_revision: account.revision });
        if (!isAccount(result) || result.status !== 'revoked' || result.id !== account.id ||
            result.instance_id !== account.instance_id || !sameEvidence(result.source_lock, account.source_lock)) {
          throw new Error('Invalid revocation receipt');
        }
        if (!signal.aborted) setNotice(t('预登记已撤销。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409 || status(error) === 404
          ? t('记录已变化，请核对更新后的列表。')
          : t('无法确认操作结果，请先核对列表再试。'));
      }
      if (!signal.aborted) {
        await reload(signal);
        if (!signal.aborted) requestAnimationFrame(() => title.current?.focus());
      }
    }),
  });

  return (
    <Card className="plugin-account-pre-enrollments">
      <h2 ref={title} tabIndex={-1}>{t('插件账号预登记')}</h2>
      <p>{t('这里只保存账号预登记，不验证发布者签名，不保存凭据，也不会运行插件或接入路由。')}</p>
      <div role="status" aria-live="polite">{notice}</div>
      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'disabled' && <p>{t('当前部署未启用本地账号预登记。')}</p>}
      {state.kind === 'error' && <p role="alert">{t('无法读取账号预登记。')}</p>}
      {state.kind !== 'loading' && <Button variant="outline" size="sm" disabled={pending} onClick={() => { const signal = controller.current?.signal; if (signal) void reload(signal); }}>{t('刷新列表')}</Button>}
      {state.kind === 'ready' && <>
        {state.accounts.length === 0 ? <p>{t('暂无账号预登记。')}</p> : (
          <ul className="plugin-account-rows">
            {state.accounts.map(account => <li key={account.id}>
              <div className="plugin-account-summary"><strong>{account.source_lock.id} · {account.source_lock.version}</strong><br /><code>{account.id}</code></div>
              <span>{account.status === 'revoked' ? t('已撤销') : t('已预登记 · 未启用')}</span>
              <details className="basis-full">
                <summary>{t('账号详情')}</summary>
                <dl className="my-2 grid gap-1 break-all">
                  <dt>{t('账号记录版本')}</dt>
                  <dd>{account.revision}</dd>
                  <dt>{t('原包 SHA-256')}</dt>
                  <dd><code>{account.source_lock.archive_sha256}</code></dd>
                  <dt>{t('凭据与登录')}</dt>
                  <dd>{account.status === 'revoked'
                    ? t('预登记已撤销，无法用于登录或刷新凭据。')
                    : t('仅预登记，未保存凭据，尚不能登录或刷新。')}</dd>
                </dl>
              </details>
              {account.status === 'pre_enrolled' && <>
                <Button variant="outline" size="sm" disabled={pending} onClick={() => confirmRevoke(account)}>{t('撤销预登记')}</Button>
                <AccountCatalogEditor account={account} disabled={pending} onGone={() => {
                  const signal = controller.current?.signal;
                  if (!signal) return;
                  setNotice(t('记录已变化，请核对更新后的列表。'));
                  void reload(signal);
                }} />
              </>}
            </li>)}
          </ul>
        )}
        {sources.kind === 'idle' || sources.kind === 'error' ? (
          <>
            {sources.kind === 'error' && <p role="alert">{t('无法读取已记录的来源。')}</p>}
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadSources()}>{t('读取已记录的来源')}</Button>
          </>
        ) : sources.kind === 'loading' ? <SkeletonList rows={1} /> : sources.locks.length === 0 ? (
          <>
            <p>{t('没有可用的来源记录。请先在插件目录记录离线证据。')}</p>
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadSources()}>{t('读取已记录的来源')}</Button>
          </>
        ) : (
          <div className="plugin-account-source">
            <Select label={t('来源记录')} value={selected} disabled={pending} onChange={event => setSelected(event.target.value)}>
              <option value="">{t('选择已记录的来源')}</option>
              {sources.locks.map((entry, index) => <option key={`${entry.id}:${entry.version}:${entry.target}`} value={String(index)}>{entry.id} · {entry.version} · {entry.archive_sha256.slice(0, 12)}</option>)}
            </Select>
            <Button size="sm" loading={pending} disabled={!lock} onClick={create}>{t('保存预登记')}</Button>
          </div>
        )}
      </>}
      <RouteNetworkPanel />
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </Card>
  );
}

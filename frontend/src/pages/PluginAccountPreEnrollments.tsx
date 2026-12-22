import PluginIcon from '../components/plugins/PluginIcon';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import PluginDetailLink from '../components/plugins/PluginDetailLink';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Select, SkeletonList, Textarea } from '../components/ui';
import { object, request, PUBLICATION_BLOCKER_TEXT, ROUTE_REASON_TEXT, MODE_TEXT, readNetwork, routeReasonText, type RouteNetwork, type PublicationBlocker, type RouteReason } from '../api/pluginRouteNetwork';
export { routeReasonText } from '../api/pluginRouteNetwork';
import { CATALOG_STATE_TEXT, SYNC_STATE_TEXT, readPublicationBlockers, type CatalogState, type SyncState } from '../api/pluginAccountCatalog';
export { readPublicationBlockers } from '../api/pluginAccountCatalog';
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

export type Account = {
  id: string;
  instance_id: string;
  revision: 1 | 2;
  status: 'pre_enrolled' | 'revoked';
  source_lock: PluginSourceMatch;
  runtime_authorized: false;
};

type Accounts = { kind: 'loading' | 'disabled' | 'error' } | { kind: 'ready'; accounts: Account[] };
type Sources = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; locks: PluginSourceMatch[] };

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

type AliasBinding = { alias: string; model_id: string };
type Preflight = { model_id: string; route_eligible: boolean; reason: RouteReason };
type PublishedModel = { public_model: string; model_id: string; account_id: string };
export type Catalog = {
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

// Known, non-sensitive service codes only. Never render arbitrary runtime error text.
const CATALOG_ERROR_CODES = new Set([
  'account_unavailable', 'runner_unavailable', 'forbidden', 'timeout', 'worker_failed',
  'not_refreshed', 'incomplete', 'protocol', 'invalid_models', 'upstream_unreachable',
]);
type Inspection = { ids: string[] } | { failure: 'unavailable' | 'unsupported' | 'unverified' };
const INSPECT_FAILURE_TEXT = {
  unavailable: '当前账号或执行器未获授权或未就绪，请核对后再检查。',
  unsupported: '此账号或所选目录操作不可用；未尝试其他方式。',
  unverified: '未取得可信的检查结果；草稿未修改。',
} as const;
function readInspection(data: Record<string, unknown>, account: Account, revision: number): Inspection {
  const row = object(data.inspection);
  if (!row || row.account_id !== account.id || row.account_revision !== account.revision ||
      row.catalog_revision !== revision || row.method !== 'models.list' ||
      row.remote_refresh_verified !== false || row.catalog_changed !== false) {
    throw new Error('Invalid inspection scope');
  }
  if (row.model_ids === null && typeof row.error_code === 'string') {
    return { failure: ['account_unavailable', 'runner_unavailable', 'forbidden'].includes(row.error_code)
      ? 'unavailable' : 'unverified' };
  }
  if (row.error_code !== null || !Array.isArray(row.model_ids) ||
      !row.model_ids.every((id): id is string => typeof id === 'string') || !validIds(row.model_ids)) {
    throw new Error('Invalid inspection receipt');
  }
  return { ids: row.model_ids };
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

export function AccountCatalogEditor({ account, disabled, onGone, requestedAlias, initialOpen = false }: {
  account: Account; disabled: boolean; onGone: () => void; requestedAlias: string | null; initialOpen?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(requestedAlias !== null || initialOpen);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Catalog | null>(null);
  const [operation, setOperation] = useState<'refresh' | 'sync'>('refresh');
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [syncConfirmed, setSyncConfirmed] = useState(false);
  const [input, setInput] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [aliasInput, setAliasInput] = useState('');
  const [bindConfirmed, setBindConfirmed] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const focusAnchor = useRef<Element | null>(null);
  const aliasRow = useRef<HTMLTableRowElement>(null);
  const focusDone = useRef(false);
  const path = `${PATH}/${encodeURIComponent(account.id)}/catalog`;

  useEffect(() => () => inflight.current?.abort(), []);

  const applyCatalog = useCallback((saved: Catalog) => {
    setInspection(null);
    setSyncConfirmed(false);
    setDraft(saved);
    setInput(saved.ids.join('\n'));
    setSelected(saved.approvedIds.length > 0 ? saved.approvedIds : saved.ids);
    setAliasInput(formatAliases(saved.approvedAliases.length > 0 ? saved.approvedAliases
      : saved.ids.map(id => ({ alias: id, model_id: id }))));
    setBindConfirmed(false);
  }, []);

  useEffect(() => {
    if (requestedAlias === null) return;
    const controller = new AbortController();
    inflight.current = controller;
    focusAnchor.current = document.activeElement;
    setBusy(true);
    void request(controller.signal, path).then(data => {
      if (!controller.signal.aborted) applyCatalog(readCatalog(data, account));
    }).catch(() => {
      // A stale URL must never loop through account reload, or fall back to another account.
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (inflight.current === controller) {
        inflight.current = null;
        setBusy(false);
      }
    });
    return () => {
      controller.abort();
      if (inflight.current === controller) inflight.current = null;
    };
  }, [account, applyCatalog, path, requestedAlias]);

  const exactMatches = requestedAlias !== null && draft?.published
    ? draft.publishedModels.filter(row => row.account_id === account.id && row.public_model === requestedAlias)
    : [];
  const exactModel = exactMatches.length === 1 ? exactMatches[0].model_id : null;
  useEffect(() => {
    const row = aliasRow.current, active = document.activeElement;
    if (!open || !row || focusDone.current || exactModel === null) return;
    focusDone.current = true;
    // Don't take focus away if the administrator moved elsewhere while the catalog loaded.
    if (active !== focusAnchor.current && active !== document.body) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [exactModel, open]);

  const load = async (signal: AbortSignal) => {
    setDraft(null);
    setInspection(null);
    setSyncConfirmed(false);
    setFailed(false);
    try {
      const found = readCatalog(await request(signal, path), account);
      if (!signal.aborted) applyCatalog(found);
    } catch (error) {
      if (signal.aborted) return;
      if (status(error) === 404 || status(error) === 409 || status(error) === 503) onGone();
      else {
        if (status(error) === 401 || status(error) === 403) setNotice(t('无权读取此账号的模型目录。请核对管理员权限后重新读取。'));
        setFailed(true);
      }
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

  // initialOpen（模型审核抽屉点开某行）：默认展开即自动读取一次草稿，无需再点一次「模型草稿」。
  const initialOpenOnce = useRef(initialOpen);
  useEffect(() => {
    if (!initialOpenOnce.current) return;
    initialOpenOnce.current = false;
    run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在挂载时自动加载一次；load/run 每次渲染重建
  }, []);

  const ids = input === '' ? [] : input.split('\n');
  const valid = validIds(ids);
  const changed = draft !== null && input !== draft.ids.join('\n');
  const reviewEdited = !!draft && (aliasInput !== formatAliases(draft.approvedAliases.length ? draft.approvedAliases
    : draft.ids.map(id => ({ alias: id, model_id: id }))) ||
    JSON.stringify(selected) !== JSON.stringify(draft.approvedIds.length ? draft.approvedIds : draft.ids));
  const invalidateOperation = (error: unknown) => {
    setDraft(null);
    setInput('');
    setSelected([]);
    setAliasInput('');
    setBindConfirmed(false);
    setInspection(null);
    setSyncConfirmed(false);
    setFailed(true);
    setNotice(status(error) === 401 || status(error) === 403
      ? t('无权读取此账号的模型目录。请核对管理员权限后重新读取。')
      : status(error) === 409
        ? t('账号或草稿已变化，请重新核对；未自动重试。')
        : status(error) === 404 || status(error) === 405 ? t('此账号或所选目录操作不可用；未尝试其他方式。')
          : t('无法确认操作结果，请先核对列表再试。'));
  };
  const inspect = () => {
    if (!draft || busy || disabled) return;
    setSyncConfirmed(false);
    setInspection(null);
    run(async signal => {
      setNotice('');
      try {
        const preview = readInspection(await request(signal, `${path}/inspect`, {
          expected_account_revision: account.revision,
          expected_catalog_revision: draft.revision,
        }), account, draft.revision);
        if (!signal.aborted) setInspection(preview);
      } catch (error) {
        if (signal.aborted) return;
        if ([401, 403, 409].includes(status(error) ?? 0)) invalidateOperation(error);
        else setInspection({ failure: status(error) === 404 || status(error) === 405 ? 'unsupported' : 'unverified' });
      }
    });
  };
  const sync = () => {
    if (!draft || busy || disabled || changed || reviewEdited || draft.revision >= CATALOG_LIMITS.revision || !syncConfirmed) return;
    setSyncConfirmed(false);
    run(async signal => {
      setNotice('');
      setInspection(null);
      try {
        const saved = readCatalog(await request(signal, `${path}/${operation}`, {
          expected_account_revision: account.revision,
          expected_catalog_revision: draft.revision,
        }), account);
        if (signal.aborted) return;
        // An unchanged successful refresh (or repeated stale result) returns the same revision.
        if (saved.origin !== 'plugin_sync' || saved.syncState === 'manual' ||
            (saved.syncState === 'fresh' && saved.syncError !== null) ||
            (saved.revision !== draft.revision + 1 && !(saved.revision === draft.revision &&
              saved.origin === draft.origin && saved.syncState === draft.syncState && saved.syncError === draft.syncError &&
              JSON.stringify(saved.ids) === JSON.stringify(draft.ids)))) throw new Error('Unexpected sync receipt');
        applyCatalog(saved);
        setNotice(saved.syncState === 'fresh' ? t('已同步此账号的上游模型，请核对草稿。') : t('未取得最新模型，请查看同步状态。'));
      } catch (error) {
        if (signal.aborted) return;
        invalidateOperation(error);
      }
    });
  };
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
    setBindConfirmed(false);
    setSyncConfirmed(false);
    setSelected(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return draft ? draft.ids.filter(item => next.has(item)) : [...next];
    });
  };
  const orderedSelected = draft ? draft.ids.filter(id => selected.includes(id)) : [];
  const parsedAliases = parseAliasLines(aliasInput);
  const aliasesByModel = new Map<string, string[]>();
  if (parsedAliases.valid) {
    for (const binding of parsedAliases.aliases) {
      const list = aliasesByModel.get(binding.model_id) ?? [];
      list.push(binding.alias);
      aliasesByModel.set(binding.model_id, list);
    }
  }
  const summaryIds = draft ? [...new Set([
    ...draft.ids,
    ...draft.preflight.map(row => row.model_id),
    ...draft.publishedModels.map(model => model.model_id),
  ])] : [];
  const routingHref = (publicModel: string) =>
    `/routing?${new URLSearchParams({ tab: 'plugins', model: publicModel, fromCatalog: account.id })}`;
  const fillDefaultAliases = () => {
    if (busy || disabled || !draft || (aliasInput.trim() !== '' && !parsedAliases.valid)) return;
    const next = [...(parsedAliases.valid ? parsedAliases.aliases : [])];
    const covered = new Set(next.map(binding => binding.model_id));
    for (const id of orderedSelected) {
      if (!covered.has(id)) {
        next.push({ alias: id, model_id: id });
        covered.add(id);
      }
    }
    setAliasInput(formatAliases(next));
    setSyncConfirmed(false);
    setBindConfirmed(false);
  };
  const query = modelFilter.trim().toLowerCase();
  const aliasMatches = new Set(query ? parsedAliases.aliases.filter(binding => binding.alias.toLowerCase().includes(query)).map(binding => binding.model_id) : []);
  const visibleIds = (draft?.ids ?? []).filter(id => !query || id.toLowerCase().includes(query) || aliasMatches.has(id));
  const aliasesValid = parsedAliases.valid &&
    parsedAliases.aliases.every(binding => orderedSelected.includes(binding.model_id));
  const canApprove = !!draft && !busy && !disabled && orderedSelected.length > 0 && aliasesValid &&
    !query && bindConfirmed && draft.revision < CATALOG_LIMITS.revision;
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
        <div><dt>{t('模型同步状态')}</dt><dd>{t(SYNC_STATE_TEXT[draft.syncState])}{draft.syncError && CATALOG_ERROR_CODES.has(draft.syncError) ? ` (${syncErrorLabel(draft.syncError, t)})` : ''}</dd></div>
        <div><dt>{t('路由快照版本')}</dt><dd>{draft.routeVersion}</dd></div>
      </dl>}
      {requestedAlias !== null && draft && <p role="status" className="form-hint">
        {exactModel === null
          ? t('此账号没有唯一匹配的已发布模型别名。')
          : <>{t('已定位已发布模型别名：')} <code>{requestedAlias}</code></>}
      </p>}
      {draft && summaryIds.length > 0 && <div className="plugin-account-model-overview">
        <h3>{t('模型审核与发布总览')}</h3>
        <div className="plugin-account-table-wrap">
          <table className="plugin-account-model-table" aria-label={t('模型审核与发布总览')}>
            <thead>
              <tr>
                <th>{t('上游模型 id')}</th>
                <th>{t('审核别名 / 公开名')}</th>
                <th>{t('预演结论 / 原因')}</th>
                <th>{t('是否已发布')}</th>
              </tr>
            </thead>
            <tbody>
              {summaryIds.map(id => {
                const preflight = draft.preflight.find(row => row.model_id === id);
                const published = draft.publishedModels.filter(model => model.model_id === id);
                const approvedAliases = draft.approvedAliases.filter(binding => binding.model_id === id).map(binding => binding.alias);
                const publicNames = [...new Set([
                  ...approvedAliases,
                  ...published.map(model => model.public_model),
                ])];
                const publishedNames = new Set(published.map(model => model.public_model));
                const focused = exactModel === id;
                return <tr key={id} ref={focused ? aliasRow : undefined} tabIndex={focused ? -1 : undefined}
                  className={focused ? 'outline outline-2 outline-offset-[-2px]' : undefined}>
                  <td><code>{id}</code></td>
                  <td>{publicNames.length === 0 ? t('无') : publicNames.map(alias =>
                    publishedNames.has(alias)
                      ? <a className="me-2 underline" key={alias} href={routingHref(alias)}>{alias}</a>
                      : <code className="me-2" key={alias}>{alias}</code>)}</td>
                  <td>{preflight
                    ? (preflight.route_eligible ? t('可参与路由') : t(ROUTE_REASON_TEXT[preflight.reason]))
                    : t('尚无预演结果')}</td>
                  <td>{published.length > 0 ? t('已发布') : t('未发布')}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </div>}
      {draft && draft.preflight.length > 0 && <ul aria-label={t('逐模型路由预演')} className="plugin-account-preflight">
        {draft.preflight.map(row => <li key={row.model_id}>
          <code>{row.model_id}</code> — {row.route_eligible ? t('可参与路由') : t(ROUTE_REASON_TEXT[row.reason])}
        </li>)}
      </ul>}
      {draft && draft.blockers.length > 0 && <ul aria-label={t('发布阻塞原因')} className="list-disc ps-5">
        {draft.blockers.map(reason => <li key={reason}>{t(PUBLICATION_BLOCKER_TEXT[reason])}</li>)}
      </ul>}
      <p role={failed ? 'alert' : 'status'}>{notice}</p>
      {busy && !draft && <SkeletonList rows={1} />}
      {failed && <>
        {!notice && <p role="alert">{t('无法读取模型草稿。')}</p>}
        <Button variant="outline" size="sm" disabled={busy || disabled} onClick={() => { setNotice(''); run(load); }}>
          {t('重新读取草稿')}
        </Button>
      </>}
      {draft && <>
        <fieldset className="plugin-account-review plugin-account-catalog-tools">
          <legend>{t('检查账号模型')}</legend>
          <p>{t('只查看此账号的插件声明，不验证远端新鲜度，也不改草稿或公开别名。')}</p>
          <Button variant="outline" size="sm" disabled={busy || disabled} onClick={inspect}>{t('只读检查模型')}</Button>
          {inspection && ('ids' in inspection
            ? <div role="status"><strong>{t('插件声明的模型（非远端刷新）')}</strong>
                {inspection.ids.length ? <ul>{inspection.ids.map(id => <li key={id}><code>{id}</code></li>)}</ul>
                  : <p>{t('插件未声明模型。')}</p>}</div>
            : <p role="alert">{t(INSPECT_FAILURE_TEXT[inspection.failure])}</p>)}
        </fieldset>
        <fieldset className="plugin-account-review plugin-account-catalog-tools">
          <legend>{t('更新此账号的私有草稿')}</legend>
          <Select label={t('同步方式')} value={operation} disabled={busy || disabled} onChange={event => {
            setOperation(event.target.value === 'sync' ? 'sync' : 'refresh');
            setSyncConfirmed(false);
          }}>
            <option value="refresh">{t('A2A 远端刷新（models.refresh）')}</option>
            <option value="sync">{t('旧版 AIGX 同步（models.list）')}</option>
          </Select>
          <p>{t('只执行所选方式。写入草稿不会自动审核或发布。')}</p>
          {(changed || reviewEdited) && <p>{t('请先处理未保存的模型或别名编辑，再更新草稿。')}</p>}
          <label><input type="checkbox" checked={syncConfirmed} disabled={busy || disabled || changed || reviewEdited || draft.revision >= CATALOG_LIMITS.revision}
            onChange={event => setSyncConfirmed(event.target.checked)} /> {t('从此账号同步，替换当前草稿；已有发布可能失效。')}</label>
          <Button variant="outline" size="sm" disabled={busy || disabled || changed || reviewEdited || !syncConfirmed || draft.revision >= CATALOG_LIMITS.revision} onClick={sync}>
            {operation === 'refresh' ? t('从远端刷新草稿') : t('同步此账号的模型')}
          </Button>
        </fieldset>
        <Textarea
          label={t('模型标识（每行一个）')}
          hint={t('区分大小写，不要留空行或首尾空白；清空文本可清空草稿。')}
          error={valid ? undefined : t('模型标识无效：最多 1024 个，不能重复，每个最多 512 字节，合计最多 262144 字节（256 KiB）。')}
          value={input}
          disabled={busy || disabled || draft.revision >= CATALOG_LIMITS.revision}
          onChange={event => { setInput(event.target.value); setSyncConfirmed(false); setBindConfirmed(false); }}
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
          <p className="plugin-account-review-counts">
            {t('已选')} {orderedSelected.length} / {t('草稿')} {draft.ids.length} · {t('公开别名')} {parsedAliases.valid ? parsedAliases.aliases.length : 0} {t('条')}
          </p>
          <label>{t('筛选此账号的模型或公开别名')}
            <input type="search" value={modelFilter} onChange={event => { setModelFilter(event.target.value); setBindConfirmed(false); }} />
          </label>
          {query && <p role="status">{t('筛选不会改变勾选。清除筛选后可保存审核。')}
            <Button size="sm" variant="outline" onClick={() => setModelFilter('')}>{t('清除筛选')}</Button>
          </p>}
          {query && visibleIds.length === 0 && <p>{t('没有匹配的模型。')}</p>}
          <div className="plugin-account-model-choices">
            {visibleIds.map(id => {
              const aliases = aliasesByModel.get(id) ?? [];
              const checked = selected.includes(id);
              const missingAlias = (parsedAliases.valid || aliasInput.trim() === '') && aliases.length === 0;
              return <div key={id} className="plugin-account-model-row">
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy || disabled}
                    onChange={event => toggleSelected(id, event.target.checked)}
                  />
                  <code>{id}</code>
                </label>
                {aliases.length > 0
                  ? <span className="plugin-account-alias-chips">{aliases.map(alias =>
                    <span key={alias} className="plugin-account-alias-chip">
                      <code>{alias}</code>
                      {alias === id ? <em>{t('默认绑定')}</em> : null}
                    </span>)}</span>
                  : missingAlias
                    ? <span className="plugin-account-alias-missing">{checked
                      ? t('此模型无公开别名，保存后无法参与路由')
                      : t('此模型无公开别名')}</span>
                    : null}
              </div>;
            })}
          </div>
          <Textarea
            label={t('模型别名绑定（每行：公开别名 => 模型标识）')}
            hint={t('公开别名区分大小写且不能重复；每个别名必须绑定到已选模型。')}
            error={aliasInput.trim() !== '' && !aliasesValid
              ? t('别名绑定无效：请检查格式、重复别名或未选中的模型。') : undefined}
            value={aliasInput}
            disabled={busy || disabled || draft.revision >= CATALOG_LIMITS.revision}
            onChange={event => { setAliasInput(event.target.value); setSyncConfirmed(false); setBindConfirmed(false); }}
            rows={3}
            spellCheck={false}
          />
          <Button variant="outline" size="sm"
            disabled={busy || disabled || orderedSelected.length === 0 || (aliasInput.trim() !== '' && !parsedAliases.valid) || draft.revision >= CATALOG_LIMITS.revision}
            onClick={fillDefaultAliases}>
            {t('为无别名的已选模型生成默认别名')}
          </Button>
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

function RouteNetworkPanel(): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [network, setNetwork] = useState<RouteNetwork | null>(null);
  const [notice, setNotice] = useState('');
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

  const workspace = (id?:string, publicModel?:string) => {
    const query = new URLSearchParams({tab:'plugins'});
    const here = new URLSearchParams(window.location.search);
    for (const key of ['account','model']) { const value = here.get(key); if (value) query.set(key, value); }
    if (id) query.set('channel',id);
    if (publicModel) query.set('model',publicModel);
    return '/routing?' + query.toString();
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
              <a href={workspace(channel.channel_id)}>{t('编辑该渠道')}</a>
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
              <a href={workspace(undefined, model.public_model)}><strong>{model.public_model}</strong></a>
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
      <a href={workspace()}>{t('打开插件路由工作区')}</a>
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
  const params = new URLSearchParams(window.location.search);
  const requestedAccount = params.get('account');
  const origin = params.get('fromProvider');
  const rawAlias = params.get('model');
  const focusedAccount = requestedAccount && params.getAll('account').length === 1 && UUID.test(requestedAccount) ? requestedAccount : null;
  const requestedAlias = rawAlias !== null && focusedAccount !== null && params.getAll('model').length === 1
    && validIds([rawAlias]) ? rawAlias : null;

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
      <h2 ref={title} tabIndex={-1}>{t('账号预登记')}</h2>
      <p>{t('这里管理账号预登记（不验证发布者签名、不保存凭据）、模型草稿审核发布与路由网络；预登记本身不会运行插件或接入路由。')}</p>
      <div role="status" aria-live="polite">{notice}</div>
      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'disabled' && <p>{t('当前部署未启用本地账号预登记。')}</p>}
      {state.kind === 'error' && <p role="alert">{t('无法读取账号预登记。')}</p>}
      {state.kind !== 'loading' && <Button variant="outline" size="sm" disabled={pending} onClick={() => { const signal = controller.current?.signal; if (signal) void reload(signal); }}>{t('刷新列表')}</Button>}
      {state.kind === 'ready' && <>
        {rawAlias !== null && (requestedAlias === null || !state.accounts.some(account => account.id === focusedAccount &&
          account.status === 'pre_enrolled')) &&
          <p role="status">{t('无法定位链接指定的账号或模型。')}</p>}
        {requestedAccount !== null && <p>{t('正在查看指定账号。')} <a className="underline" href="/model-manage?tab=review">{t('查看所有账号')}</a></p>}
        {state.accounts.length === 0 ? <p>{t('暂无账号预登记。')}</p> : (
          <ul className="plugin-account-rows">
            {requestedAccount !== null && !state.accounts.some(account => account.id === focusedAccount) && <li>{t('未找到指定账号的预登记记录。')}</li>}
            {state.accounts.filter(account => requestedAccount === null || account.id === focusedAccount).map(account => <li key={account.id}>
              <PluginIcon pluginId={account.source_lock.id} size={24} />
              <div className="plugin-account-summary"><strong>{account.source_lock.id} · {account.source_lock.version}</strong><br /><code>{account.id}</code></div>
              {(origin === null || (requestedAccount === account.id && params.getAll('fromProvider').length === 1 && UUID.test(origin))) &&
                <a href={`/channels?tab=provider-accounts&catalogAccount=${encodeURIComponent(account.id)}${origin === null ? '' : '&providerAccount=' + encodeURIComponent(origin)}`}>{t('查看关联的账号')}</a>}
              <PluginDetailLink lock={account.source_lock} />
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
                <a href={`/channels/checkins?account=${encodeURIComponent(account.id)}`}>{t('查看此账号的上游签到')}</a>
                <AccountCatalogEditor key={JSON.stringify([account.id, account.instance_id, account.revision,
                  account.source_lock.id, account.source_lock.version, account.source_lock.target, account.source_lock.catalog_sha256,
                  account.source_lock.archive_sha256, account.source_lock.archive_bytes, requestedAlias])} account={account} disabled={pending}
                  requestedAlias={requestedAlias} onGone={() => {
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

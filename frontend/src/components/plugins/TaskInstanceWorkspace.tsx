import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskExecutionOutcome, TaskPluginAction } from '../../api/taskPlugins';
import { Button, Input } from '../ui';
import TaskDynamicForm, { OutcomePanel } from './TaskDynamicForm';
import {
  applyFormPatch,
  EMPTY_MANIFEST,
  fieldDefaultValues,
  isFieldVisible,
  isSecretField,
  missingRequiredFields,
  type TaskFormManifest,
} from './taskFormValues';

export type Draft = {
  cron: string;
  timezone: string;
  values: Record<string, unknown>;
  clearSecrets: string[];
};
export type HistoryStatus = 'running' | 'succeeded' | 'failed' | 'uncertain';
export type Instance = {
  id: string;
  revision: string;
  name: string;
  enabled: boolean;
  draft: Draft;
  manifest?: TaskFormManifest;
  savedSecrets?: Record<string, boolean>;
  secretMigrationKeys?: readonly string[];
  statusSummary?: Record<string, string>;
  nextAt?: string;
  historyRevision?: string;
  history?: readonly { id: string; status: HistoryStatus; startedAt?: string; finishedAt?: string; durationMs?: number;
    trigger?: 'manual' | 'schedule' | 'action'; summary?: string }[];
};
export type SaveAction = { kind: 'save'; id: string; revision: string; draft: Draft };
export type ControlAction = { kind: 'run' | 'enable' | 'disable' | 'delete'; id: string; revision: string };
export type PluginActionTrigger = {
  kind: 'action';
  id: string;
  revision: string;
  actionId: string;
  values: Record<string, unknown>;
};
export type Action = SaveAction | ControlAction | PluginActionTrigger;
export type ApprovedVersion = { pluginId: string; version: string; manifest?: TaskFormManifest };
export type CreateDraft = {
  pluginId: string;
  version: string;
  cron: string;
  timezone: string;
  enabled: false;
  values: Record<string, unknown>;
};
export type Creation = { approved: readonly ApprovedVersion[]; submit: (draft: CreateDraft) => Promise<void> };

export type Gateway = {
  save?: (action: SaveAction) => Promise<void>;
  run?: (action: ControlAction) => Promise<TaskExecutionOutcome | undefined>;
  enable?: (action: ControlAction) => Promise<void>;
  disable?: (action: ControlAction) => Promise<void>;
  delete?: (action: ControlAction) => Promise<void>;
  action?: (action: PluginActionTrigger) => Promise<TaskExecutionOutcome | undefined>;
  clearHistory?: (input: { id: string; revision: string; historyRevision: string }) => Promise<void>;
};

type Failure = { detail?: string; conflict: boolean };

function failureOf(cause: unknown): Failure {
  const status = typeof cause === 'object' && cause !== null && 'status' in cause
    ? (cause as { status?: unknown }).status
    : undefined;
  const detail = cause instanceof Error && cause.message ? cause.message : undefined;
  return { conflict: status === 409, ...(detail ? { detail } : {}) };
}

function FailureMessage({ failure }: { failure: Failure }) {
  const { t } = useTranslation();
  return <p role="alert">{failure.conflict
    ? t('操作冲突（409）：{{detail}}', { detail: failure.detail || t('请刷新后重试') })
    : failure.detail ? `${t('操作失败')}：${failure.detail}` : t('操作失败')}</p>;
}

function cloneDraft(draft: Draft): Draft {
  return {
    cron: draft.cron,
    timezone: draft.timezone,
    values: { ...draft.values },
    clearSecrets: [...draft.clearSecrets],
  };
}

function InstanceEditor({ instance, gateway }: { instance: Instance; gateway?: Gateway }) {
  const { t } = useTranslation();
  const manifest = instance.manifest;
  const fields = (manifest ?? EMPTY_MANIFEST).fields;
  const [draft, setDraft] = useState<Draft>(() => cloneDraft(instance.draft));
  const [leaveEmpty, setLeaveEmpty] = useState<readonly string[]>([]);
  const [scrubbedLegacyKeys, setScrubbedLegacyKeys] = useState<readonly string[]>([]);
  const secretKeys = fields.filter(isSecretField).map(field => field.key).sort();
  const secretKeyStamp = JSON.stringify(secretKeys);
  const [previousSecretKeyStamp, setPreviousSecretKeyStamp] = useState(secretKeyStamp);
  const contract = JSON.stringify(manifest ?? null);
  const activeForm = useRef({ fields, contract, generation: 0 });
  useLayoutEffect(() => {
    const previous = activeForm.current;
    activeForm.current = {
      fields,
      contract,
      generation: previous.generation + (previous.contract === contract ? 0 : 1),
    };
  }, [fields, contract]);

  if (previousSecretKeyStamp !== secretKeyStamp) {
    const previous = new Set<string>(JSON.parse(previousSecretKeyStamp));
    const current = new Set(secretKeys);
    const changed = new Set([...previous, ...current].filter(key => previous.has(key) !== current.has(key)));
    // Discard only draft values that crossed the plain/secret boundary before the form renders.
    const newLegacy = secretKeys.filter(key => changed.has(key)
      && Object.prototype.hasOwnProperty.call(draft.values, key) && draft.values[key] != null && draft.values[key] !== '');
    setPreviousSecretKeyStamp(secretKeyStamp);
    setDraft(next => ({
      ...next,
      values: Object.fromEntries(Object.entries(next.values).filter(([key]) => !changed.has(key))),
      clearSecrets: next.clearSecrets.filter(key => !changed.has(key)),
    }));
    setLeaveEmpty(keys => keys.filter(key => !changed.has(key)));
    setScrubbedLegacyKeys(keys => [...new Set([...keys.filter(key => current.has(key)), ...newLegacy])]);
  }
  const [savedSecrets, setSavedSecrets] = useState<Record<string, boolean>>(() => ({ ...(instance.savedSecrets ?? {}) }));
  const [statusSummary, setStatusSummary] = useState<Record<string, string>>(() => ({ ...(instance.statusSummary ?? {}) }));
  const [outcome, setOutcome] = useState<TaskExecutionOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyActionId, setBusyActionId] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirm, setConfirm] = useState(false);
  const deletionActions = useRef<HTMLDivElement>(null);
  const pendingDeleteFocus = useRef<'cancel' | 'trigger' | null>(null);
  useLayoutEffect(() => {
    const target = pendingDeleteFocus.current;
    if (!target || (target === 'cancel') !== confirm) return;
    pendingDeleteFocus.current = null;
    deletionActions.current?.querySelector<HTMLButtonElement>(`button[data-delete-focus="${target}"]:not([disabled])`)?.focus();
  }, [confirm]);
  const [settled, setSettled] = useState(false);
  const [clearRevision, confirmClear] = useState<string | null>(null);
  const [clearedRevision, setCleared] = useState<string | null>(null);
  const resetAfterSave = useRef(false);
  const eligible = !busy && !settled && !busyActionId;
  const missingRequired = manifest ? missingRequiredFields(fields, draft.values, savedSecrets) : [];
  const pendingMigrations = fields.filter(field => {
    const value = draft.values[field.key];
    return (instance.secretMigrationKeys?.includes(field.key) || scrubbedLegacyKeys.includes(field.key))
      && !savedSecrets[field.key] && !(typeof value === 'string' && value.length > 0);
  });
  const migrationBlocked = pendingMigrations.some(field => !leaveEmpty.includes(field.key));

  // Resync server metadata whenever the parent reloads this instance. Draft edits
  // survive run/action refreshes; a successful save resets the draft to the
  // server-canonical values (and clears the outcome panel).
  useEffect(() => {
    setSavedSecrets({ ...(instance.savedSecrets ?? {}) });
    setStatusSummary({ ...(instance.statusSummary ?? {}) });
    setSettled(false);
    setConfirm(false);
    if (resetAfterSave.current) {
      resetAfterSave.current = false;
      setDraft(cloneDraft(instance.draft));
      setLeaveEmpty([]);
      setScrubbedLegacyKeys([]);
      setOutcome(null);
      setFailure(null);
    }
  }, [instance]);

  function applyOutcome(result: TaskExecutionOutcome | undefined, requestGeneration: number) {
    if (!result) return;
    setOutcome(result);
    if (result.statusPatch) setStatusSummary(prev => ({ ...prev, ...result.statusPatch }));
    if (manifest && result.patchForm) {
      setDraft(prev => {
        if (activeForm.current.generation !== requestGeneration) return prev;
        const patched = applyFormPatch(activeForm.current.fields, prev.values, result.patchForm);
        return patched ? { ...prev, values: patched } : prev;
      });
    }
  }

  function updateField(key: string, value: unknown) {
    setLeaveEmpty(keys => keys.filter(item => item !== key));
    setDraft(prev => ({
      ...prev,
      values: { ...prev.values, [key]: value },
      clearSecrets: prev.clearSecrets.filter(item => item !== key),
    }));
  }

  function clearSecret(key: string) {
    setDraft(prev => ({
      ...prev,
      values: { ...prev.values, [key]: '' },
      clearSecrets: prev.clearSecrets.includes(key) ? prev.clearSecrets : [...prev.clearSecrets, key],
    }));
    setSavedSecrets(prev => ({ ...prev, [key]: false }));
  }

  async function submit(kind: 'save' | 'run' | 'enable' | 'disable' | 'delete') {
    if (!eligible || (kind === 'save' && migrationBlocked)) return;
    const identity = { id: instance.id, revision: instance.revision };
    setBusy(true);
    setFailure(null);
    try {
      if (kind === 'save') {
        const save = gateway?.save;
        if (!save) return;
        resetAfterSave.current = true;
        await save({ kind, ...identity, draft });
      } else if (kind === 'run') {
        const run = gateway?.run;
        if (!run) return;
        const generation = activeForm.current.generation;
        applyOutcome(await run({ kind, ...identity }), generation);
      } else if (kind === 'enable') {
        const enable = gateway?.enable;
        if (!enable) return;
        await enable({ kind, ...identity });
      } else if (kind === 'disable') {
        const disable = gateway?.disable;
        if (!disable) return;
        await disable({ kind, ...identity });
      } else {
        const remove = gateway?.delete;
        if (!remove) return;
        await remove({ kind, ...identity });
      }
      if (kind !== 'run' && (kind !== 'save' || resetAfterSave.current)) setSettled(true);
      setConfirm(false);
    } catch (cause) {
      if (kind === 'save') resetAfterSave.current = false;
      setFailure(failureOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function triggerAction(definition: TaskPluginAction) {
    const trigger = gateway?.action;
    if (!trigger || !eligible) return;
    setBusyActionId(definition.id);
    setFailure(null);
    try {
      const generation = activeForm.current.generation;
      applyOutcome(await trigger({
        kind: 'action',
        id: instance.id,
        revision: instance.revision,
        actionId: definition.id,
        values: draft.values,
      }), generation);
    } catch (cause) {
      setFailure(failureOf(cause));
    } finally {
      setBusyActionId('');
    }
  }

  return <article className="plugin-job space-y-3 py-3">
    <h3>{instance.name} · <span className="plugin-state" data-active={instance.enabled}>{instance.enabled ? t('已启用') : t('已禁用')}</span></h3>
    {instance.enabled && instance.nextAt && <p>{t('下次执行')}：<time dateTime={instance.nextAt}>{instance.nextAt}</time></p>}
    <fieldset disabled={!eligible} className="grid gap-2 sm:grid-cols-2">
      <Input label={'Cron'} value={draft.cron}
        onChange={event => setDraft({ ...draft, cron: event.target.value })} />
      <Input label={t('计划时区')} value={draft.timezone}
        onChange={event => setDraft({ ...draft, timezone: event.target.value })} />
    </fieldset>
    {manifest ? (
      <TaskDynamicForm
        manifest={manifest}
        values={draft.values}
        savedSecrets={savedSecrets}
        statusSummary={statusSummary}
        disabled={!eligible}
        busyActionId={busyActionId}
        outcome={outcome}
        onChange={updateField}
        onClearSecret={clearSecret}
        onTriggerAction={gateway?.action ? triggerAction : undefined}
      />
    ) : <>
      <p className="form-hint">{t('插件元数据不可用，无法显示动态字段。')}</p>
      {outcome && <OutcomePanel outcome={outcome} />}
    </>}
    {missingRequired.length > 0 && (
      <p role="status" className="form-hint">
        {t('请填写必填项：{{fields}}', { fields: missingRequired.map(field => field.label).join('、') })}
      </p>
    )}
    {pendingMigrations.length > 0 && (
      <div className="space-y-2 rounded border border-current p-3 text-sm">
        <p role="status">{t('这些字段已改为密钥。请重新输入，或确认留空后保存。')}</p>
        {pendingMigrations.map(field => (
          field.required && isFieldVisible(field, draft.values, fields)
            ? <p key={field.key}>{t('请重新输入 {{field}}', { field: field.label })}</p>
            : <label key={field.key} className="flex items-center gap-2">
              <input type="checkbox" checked={leaveEmpty.includes(field.key)} disabled={!eligible}
                onChange={event => {
                  const checked = event.target.checked;
                  setLeaveEmpty(keys => checked ? [...keys, field.key] : keys.filter(key => key !== field.key));
                }} />
              {t('将 {{field}} 留空，不沿用旧值', { field: field.label })}
            </label>
        ))}
      </div>
    )}
    <div className="plugin-job-actions" ref={deletionActions}>
      <Button disabled={!eligible || !gateway?.save || !draft.cron.trim() || !draft.timezone.trim()
        || missingRequired.length > 0 || migrationBlocked} onClick={() => void submit('save')}>{t('保存')}</Button>
      <Button variant="outline" disabled={!eligible || !gateway?.run || !instance.enabled} onClick={() => void submit('run')}>{t('运行')}</Button>
      {!instance.enabled && gateway?.enable && <Button disabled={!eligible} onClick={() => void submit('enable')}>{t('启用')}</Button>}
      <Button variant="outline" disabled={!eligible || !gateway?.disable || !instance.enabled} onClick={() => void submit('disable')}>{t('停用')}</Button>
      {!confirm && <Button variant="outline" disabled={!eligible || !gateway?.delete} data-delete-focus="trigger" onClick={() => { pendingDeleteFocus.current = 'cancel'; setConfirm(true); }}>{t('删除')}</Button>}
      {confirm && <>
        <Button variant="outline" disabled={busy} data-delete-focus="cancel" onClick={() => { pendingDeleteFocus.current = 'trigger'; setConfirm(false); }}>{t('取消')}</Button>
        <Button variant="danger" disabled={!eligible} onClick={() => void submit('delete')}>{t('确认删除')}</Button>
      </>}
    </div>
    {failure && <FailureMessage failure={failure} />}
    {instance.history !== undefined && <details>
      <summary>{t('执行记录')}</summary>
      {instance.history.length === 0 ? <p>{t('暂无记录')}</p> : <ul>{instance.history.map(event => <li key={event.id}>
        {t(event.status === 'running' ? '运行中' : event.status === 'succeeded' ? '成功' : event.status === 'uncertain' ? '结果不确定' : '失败')}
        {event.trigger && <> · {t(event.trigger === 'schedule' ? '定时触发' : event.trigger === 'manual' ? '手动运行' : '按钮操作')}</>}
        {event.startedAt && <> · {t('开始时间')} <time dateTime={event.startedAt}>{event.startedAt}</time></>}
        {Number.isFinite(event.durationMs) && event.durationMs! >= 0 && <> · {event.durationMs} ms</>}
        {event.finishedAt && <> · <time dateTime={event.finishedAt}>{event.finishedAt}</time></>}
        {event.summary && <p className="break-all">{event.summary}</p>}
      </li>)}</ul>}
      {!!instance.history.length && instance.historyRevision && gateway?.clearHistory && <>
        <Button disabled={!eligible || clearedRevision === instance.historyRevision} onClick={() => confirmClear(instance.historyRevision!)}>{t('清空记录')}</Button>
        {clearRevision === instance.historyRevision && <>
          <Button disabled={!eligible} onClick={async () => {
            if (!eligible || !clearRevision || !gateway.clearHistory) return;
            setBusy(true); setFailure(null);
            try {
              await gateway.clearHistory({ id: instance.id, revision: instance.revision, historyRevision: clearRevision });
              setCleared(clearRevision);
            } catch (cause) { setFailure(failureOf(cause)); } finally { setBusy(false); confirmClear(null); }
          }}>{t('确认清空记录')}</Button>
          <Button disabled={busy} onClick={() => confirmClear(null)}>{t('取消')}</Button>
        </>}
      </>}
    </details>}
  </article>;
}

function CreateInstance({ creation }: { creation: Creation }) {
  const { t } = useTranslation();
  const [selection, select] = useState('');
  const [cron, setCron] = useState('');
  const [timezone, setTimezone] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [savedSecrets] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const key = (v: ApprovedVersion) => JSON.stringify([v.pluginId, v.version]);
  const approved = creation.approved.find(v => key(v) === selection);
  const manifest = approved?.manifest;
  const missingRequired = manifest ? missingRequiredFields(manifest.fields, values, savedSecrets) : [];
  const valid = Boolean(approved) && cron.trim().length > 0 && timezone.trim().length > 0
    && missingRequired.length === 0 && !busy;
  function choose(next: string) {
    select(next);
    const picked = creation.approved.find(v => key(v) === next);
    setValues(picked?.manifest ? fieldDefaultValues(picked.manifest.fields) : {});
    setFailure(null);
  }
  return <form className="space-y-2" onSubmit={async event => {
    event.preventDefault();
    if (!valid || !approved) return;
    setBusy(true);
    setFailure(null);
    try {
      await creation.submit({
        pluginId: approved.pluginId,
        version: approved.version,
        cron: cron.trim(),
        timezone: timezone.trim(),
        enabled: false,
        values,
      });
      select(''); setCron(''); setTimezone(''); setValues({});
    } catch (cause) {
      setFailure(failureOf(cause));
    } finally {
      setBusy(false);
    }
  }}>
    <label className="block">{t('定时任务插件')}
      <select value={selection} disabled={busy} onChange={event => choose(event.target.value)}>
        <option value="">{t('请选择')}</option>
        {creation.approved.map(v => <option key={key(v)} value={key(v)}>{v.pluginId} · {v.version}</option>)}
      </select>
    </label>
    <Input label="Cron" required disabled={busy} value={cron} onChange={event => setCron(event.target.value)} />
    <Input label={t('计划时区')} required disabled={busy} value={timezone} onChange={event => setTimezone(event.target.value)} />
    {manifest && (
      <TaskDynamicForm
        manifest={manifest}
        values={values}
        savedSecrets={savedSecrets}
        statusSummary={{}}
        disabled={busy}
        onChange={(fieldKey, value) => setValues(prev => ({ ...prev, [fieldKey]: value }))}
        onClearSecret={fieldKey => setValues(prev => ({ ...prev, [fieldKey]: '' }))}
      />
    )}
    {missingRequired.length > 0 && (
      <p role="status" className="form-hint">
        {t('请填写必填项：{{fields}}', { fields: missingRequired.map(field => field.label).join('、') })}
      </p>
    )}
    <Button type="submit" disabled={!valid}>{t('创建任务')}</Button>
    {failure && <FailureMessage failure={failure} />}
  </form>;
}

/** No HTTP transport here. Supply only redacted display parameters and already-authorized operations. */
export default function TaskInstanceWorkspace({ instances, gateway, creation }: { instances?: readonly Instance[]; gateway?: Gateway; creation?: Creation }) {
  const { t } = useTranslation();
  if (instances === undefined) return <p role="status">{t('任务实例接口尚未接入。这里不会创建排程、运行插件或显示虚构的执行记录。')}</p>;
  return <>{!!creation?.approved.length && <CreateInstance creation={creation} />}
    {!instances.length && <p>{t('暂无记录')}</p>}<div className="divide-y">{instances.map(instance => <InstanceEditor key={instance.id}
    instance={instance} gateway={gateway} />)}</div></>;
}

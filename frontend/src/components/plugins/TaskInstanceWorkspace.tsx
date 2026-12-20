import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input } from '../ui';

export type Draft = { cron: string; timezone: string; parameters: Record<string, string> };
export type HistoryStatus = 'running' | 'succeeded' | 'failed' | 'uncertain';
export type Instance = { id: string; revision: string; name: string; enabled: boolean; draft: Draft;
  nextAt?: string; historyRevision?: string;
  history?: readonly { id: string; status: HistoryStatus; startedAt?: string; finishedAt?: string; durationMs?: number; trigger?: 'manual' | 'schedule' | 'action'; summary?: string }[] };
export type Action = { id: string; revision: string } & (
  { kind: 'save'; draft: Draft } | { kind: 'run' | 'enable' | 'disable' | 'delete' });
export type ApprovedVersion = { pluginId: string; version: string };
export type CreateDraft = ApprovedVersion & { cron: string; timezone: string; enabled: false };
export type Creation = { approved: readonly ApprovedVersion[]; submit: (draft: CreateDraft) => Promise<void> };

export type Gateway = Partial<Record<Action['kind'], (action: Action) => Promise<void>>> & {
  clearHistory?: (input: { id: string; revision: string; historyRevision: string }) => Promise<void>;
};

function InstanceEditor({ instance, gateway }: { instance: Instance; gateway?: Gateway }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(instance.draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [settled, setSettled] = useState(false);
  const [clearRevision, confirmClear] = useState<string | null>(null);
  const [clearedRevision, setCleared] = useState<string | null>(null);
  const eligible = !busy && !settled;
  async function submit(kind: Action['kind']) {
    const handler = gateway?.[kind];
    if (!handler || !eligible) return;
    const identity = { id: instance.id, revision: instance.revision };
    setBusy(true);
    setError(false);
    try {
      await handler(kind === 'save' ? { kind, ...identity, draft } : { kind, ...identity });
      if (kind !== 'run') setSettled(true);
      setConfirm(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <article className="space-y-3 py-3">
    <h3>{instance.name} · {instance.enabled ? t('已启用') : t('已禁用')}</h3>
    {instance.enabled && instance.nextAt && <p>{t('下次执行')}：<time dateTime={instance.nextAt}>{instance.nextAt}</time></p>}
    <fieldset disabled={!eligible} className="grid gap-2 sm:grid-cols-2">
      <Input label={'Cron'} value={draft.cron}
        onChange={event => setDraft({ ...draft, cron: event.target.value })} />
      <Input label={t('计划时区')} value={draft.timezone}
        onChange={event => setDraft({ ...draft, timezone: event.target.value })} />
      {Object.entries(draft.parameters).map(([key, value]) =>
        <Input key={key} label={key} value={value}
          onChange={event => setDraft({ ...draft, parameters: { ...draft.parameters, [key]: event.target.value } })} />)}
    </fieldset>
    <div className="flex flex-wrap gap-2">
      <Button disabled={!eligible || !gateway?.save || !draft.cron.trim() || !draft.timezone.trim()} onClick={() => void submit('save')}>{t('保存')}</Button>
      <Button disabled={!eligible || !gateway?.run || !instance.enabled} onClick={() => void submit('run')}>{t('运行')}</Button>
      {!instance.enabled && gateway?.enable && <Button disabled={!eligible} onClick={() => void submit('enable')}>{t('启用')}</Button>}
      <Button disabled={!eligible || !gateway?.disable || !instance.enabled} onClick={() => void submit('disable')}>{t('停用')}</Button>
      <Button disabled={!eligible || !gateway?.delete} onClick={() => setConfirm(true)}>{t('删除')}</Button>
      {confirm && <>
        <Button disabled={!eligible} onClick={() => void submit('delete')}>{t('确认删除')}</Button>
        <Button disabled={busy} onClick={() => setConfirm(false)}>{t('取消')}</Button>
      </>}
    </div>
    {error && <p role="alert">{t('操作失败')}</p>}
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
            setBusy(true); setError(false);
            try {
              await gateway.clearHistory({ id: instance.id, revision: instance.revision, historyRevision: clearRevision });
              setCleared(clearRevision);
            } catch { setError(true); } finally { setBusy(false); confirmClear(null); }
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
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const key = (v: ApprovedVersion) => JSON.stringify([v.pluginId, v.version]);
  const approved = creation.approved.find(v => key(v) === selection);
  const valid = approved && cron.trim() && timezone.trim() && !busy;
  return <form className="space-y-2" onSubmit={async event => {
    event.preventDefault();
    if (!valid || !approved) return;
    setBusy(true);
    setFailed(false);
    try {
      await creation.submit({ ...approved, cron: cron.trim(), timezone: timezone.trim(), enabled: false });
      select(''); setCron(''); setTimezone('');
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }}>
    <label className="block">{t('定时任务插件')}
      <select value={selection} disabled={busy} onChange={event => select(event.target.value)}>
        <option value="">{t('请选择')}</option>
        {creation.approved.map(v => <option key={key(v)} value={key(v)}>{v.pluginId} · {v.version}</option>)}
      </select>
    </label>
    <Input label="Cron" required disabled={busy} value={cron} onChange={event => setCron(event.target.value)} />
    <Input label={t('计划时区')} required disabled={busy} value={timezone} onChange={event => setTimezone(event.target.value)} />
    <Button type="submit" disabled={!valid}>{t('创建任务')}</Button>
    {failed && <p role="alert">{t('操作失败')}</p>}
  </form>;
}

/** No HTTP transport here. Supply only redacted display parameters and already-authorized operations. */
export default function TaskInstanceWorkspace({ instances, gateway, creation }: { instances?: readonly Instance[]; gateway?: Gateway; creation?: Creation }) {
  const { t } = useTranslation();
  if (instances === undefined) return <p role="status">{t('任务实例接口尚未接入。这里不会创建排程、运行插件或显示虚构的执行记录。')}</p>;
  return <>{!!creation?.approved.length && <CreateInstance creation={creation} />}
    {!instances.length && <p>{t('暂无记录')}</p>}<div className="divide-y">{instances.map(instance => <InstanceEditor key={JSON.stringify([instance.id, instance.revision])}
    instance={instance} gateway={gateway} />)}</div></>;
}

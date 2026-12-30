import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, EmptyState, Input, Select, Switch } from '../../components/ui';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import {
  createPlatformSchedule, deletePlatformSchedule, getPlatformScheduleResults, listPlatformSchedules, updatePlatformSchedule,
  type PlatformApplyResult, type PlatformSchedule, type PlatformScheduleResultRow,
} from '../../api/checkinPlatform';
import type { CheckinAccount, CheckinIndex } from './types';
import { readMasterEnabled, participates } from './types';
import PlanOverview from './PlanOverview';
import PlatformPlanCoverage from './PlatformPlanCoverage';
import CheckinMasterSwitch from './MasterSwitch';
import { formatShort, formatTime } from './shared';

type ScheduleState = ReturnType<typeof readCheckinSchedule>;

function accountHref(accountId: string, plugin = ''): string {
  const query = new URLSearchParams({ tab: 'schedule' });
  if (plugin) query.set('plugin', plugin);
  query.set('account', accountId);
  return '/channels/checkins?' + query.toString();
}

const ENABLED_STATES: ReadonlyArray<ScheduleState['state']> = ['legacy_active', 'window_active'];

function stateLabel(state: ScheduleState['state'], t: (k: string) => string): string {
  switch (state) {
    case 'legacy_active': return t('自动签到已开启');
    case 'legacy_disabled': return t('自动签到关闭');
    case 'window_active': return t('每日签到时段已开启');
    case 'window_disabled': return t('每日签到时段未启用。');
    case 'unconfigured': return t('未配置');
    default: return t('签到计划状态未知');
  }
}

function ScheduleLine({ row, activePlugin = '' }: { row: CheckinAccount; activePlugin?: string }) {
  const { t, i18n } = useTranslation();
  const schedule = readCheckinSchedule(row);
  const enabled = ENABLED_STATES.includes(schedule.state);
  const href = accountHref(row.account_id, activePlugin);
  return <li className="ck-schedule-line">
    <Link className="ck-schedule-name break-all underline" to={href}>
      {row.current_display_name && <>{row.current_display_name} · </>}{row.plugin_id} · <code>{row.account_id}</code>
    </Link>
    <Badge tone={enabled ? 'success' : 'neutral'}>{stateLabel(schedule.state, t)}</Badge>
    <Badge>{checkinCapabilityStateLabel(row.capability.state, t)}</Badge>
    {schedule.windowText && <span className="ck-schedule-tz">{t('窗口 {{w}}', { w: schedule.windowText })}</span>}
    {schedule.cron && <code className="ck-schedule-cron">{schedule.cron}</code>}
    {schedule.timezone && <span className="ck-schedule-tz">{schedule.timezone}</span>}
    {row.plan.updated_utc_ms && <span className="ck-schedule-updated">{t('更新于 {{time}}', { time: formatTime(row.plan.updated_utc_ms, i18n?.language) })}</span>}
    {!row.account_active && <Badge>{t('已撤销')}</Badge>}
    <Link className="ck-schedule-edit underline" to={href}>{t('编辑计划')}</Link>
  </li>;
}

type Draft = { plugin_id: string; cron: string; timezone: string; enabled: boolean; revision: number | null };
type PlatformState =
  | { kind: 'loading' }
  | { kind: 'ready'; schedules: PlatformSchedule[] }
  | { kind: 'error' };
type DetailState =
  | { kind: 'loading'; plugin_id: string }
  | { kind: 'ready'; plugin_id: string; rows: PlatformScheduleResultRow[] }
  | { kind: 'error'; plugin_id: string };

function statusOf(error: unknown): number | undefined {
  const value = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  return typeof value === 'number' ? value : undefined;
}

/** 「定时签到」tab：平台级（按 provider 插件）签到计划 + 账号级计划。 */
export default function ScheduleTab({ index, scoped, visible = true, generation = 0, activePlugin = '', onSelectPlugin, onChanged }: {
  index: CheckinIndex;
  scoped: CheckinAccount[];
  visible?: boolean;
  generation?: number;
  activePlugin?: string;
  onSelectPlugin?: (id: string) => void;
  onChanged?: (settings?: CheckinIndex['settings']) => void;
}) {
  const { t, i18n } = useTranslation();
  const [platform, setPlatform] = useState<PlatformState>({ kind: 'loading' });
  const [reloadToken, setReloadToken] = useState(0);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [applyResults, setApplyResults] = useState<PlatformApplyResult[] | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const lock = useRef(false);
  const listController = useRef<AbortController | null>(null);
  const detailController = useRef<AbortController | null>(null);
  const actionControllers = useRef<Set<AbortController>>(new Set());

  useEffect(() => () => {
    detailController.current?.abort();
    for (const ctrl of actionControllers.current) ctrl.abort();
    actionControllers.current.clear();
  }, []);

  // 隐藏、手动刷新或写入后替换请求。普通索引轮询复用仍在途的读取。
  useEffect(() => {
    if (!visible) setPlatform({ kind: 'loading' });
    return () => {
      listController.current?.abort();
      listController.current = null;
    };
  }, [visible, generation, reloadToken]);

  useEffect(() => {
    if (!visible || listController.current) return;
    const controller = new AbortController();
    listController.current = controller;
    listPlatformSchedules(controller.signal).then(
      rows => { if (!controller.signal.aborted) setPlatform({ kind: 'ready', schedules: rows }); },
      () => { if (!controller.signal.aborted) setPlatform({ kind: 'error' }); },
    ).finally(() => { if (listController.current === controller) listController.current = null; });
  }, [visible, generation, reloadToken, index]);

  const describeError = (error: unknown): string => {
    const status = statusOf(error);
    if (status === 401 || status === 403) return t('权限不足：仅管理员可以管理平台级签到计划。');
    if (status === 404) return t('未找到该平台级签到计划。');
    if (status === 409) return t('冲突：计划或账号状态已变化，请刷新后重试。');
    if (status === 400) return t('输入无效：请检查 cron 与时区。');
    return t('操作失败，请刷新后核对。');
  };

  const runAction = async (fn: (signal: AbortSignal) => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    const controller = new AbortController();
    actionControllers.current.add(controller);
    try {
      await fn(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setNotice(describeError(error));
    } finally {
      actionControllers.current.delete(controller);
      lock.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const applyOutcomeText = (outcome: string): string => {
    switch (outcome) {
      case 'enabled': return t('已启用');
      case 'disabled': return t('已关闭');
      case 'conflict': return t('冲突');
      case 'unsupported': return t('不支持签到');
      case 'invalid_input': return t('输入无效');
      case 'not_found': return t('账号不存在');
      default: return t('未应用');
    }
  };

  const saveDraft = () => {
    if (!editing || !canSave) return;
    const draft = editing;
    void runAction(async signal => {
      const payload = { cron: draft.cron, timezone: draft.timezone, enabled: draft.enabled };
      const result = draft.revision === null
        ? await createPlatformSchedule(signal, { plugin_id: draft.plugin_id, ...payload })
        : await updatePlatformSchedule(signal, draft.plugin_id, { expected_revision: draft.revision, ...payload });
      if (signal.aborted) return;
      setApplyResults(result.results);
      setEditing(null);
      setReloadToken(value => value + 1);
      onChanged?.();
    });
  };

  const toggle = (schedule: PlatformSchedule) => {
    void runAction(async signal => {
      const result = await updatePlatformSchedule(signal, schedule.plugin_id, {
        expected_revision: schedule.revision,
        cron: schedule.cron,
        timezone: schedule.timezone,
        enabled: !schedule.enabled,
      });
      if (signal.aborted) return;
      setApplyResults(result.results);
      setReloadToken(value => value + 1);
      onChanged?.();
    });
  };

  const remove = (schedule: PlatformSchedule) => {
    // 删除即停用该插件所有已开启的账号计划（后端会先关闭再移除），所以必须二次确认。
    const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(t('确定删除「{{name}}」的平台级计划？对应的账号级计划会一并关闭，签到记录保留。', { name: schedule.plugin_id }))
      : true;
    if (!confirmed) return;
    void runAction(async signal => {
      await deletePlatformSchedule(signal, schedule.plugin_id, schedule.revision);
      if (signal.aborted) return;
      setApplyResults(null);
      setDetail(null);
      setReloadToken(value => value + 1);
      onChanged?.();
    });
  };

  const toggleResults = (pluginId: string) => {
    if (detail?.plugin_id === pluginId) {
      detailController.current?.abort();
      detailController.current = null;
      setDetail(null);
      return;
    }
    detailController.current?.abort();
    const controller = new AbortController();
    detailController.current = controller;
    setDetail({ kind: 'loading', plugin_id: pluginId });
    getPlatformScheduleResults(controller.signal, pluginId).then(
      rows => {
        if (controller.signal.aborted) return;
        setDetail(current => current?.plugin_id === pluginId ? { kind: 'ready', plugin_id: pluginId, rows } : current);
      },
      () => {
        if (controller.signal.aborted) return;
        setDetail(current => current?.plugin_id === pluginId ? { kind: 'error', plugin_id: pluginId } : current);
      },
    );
  };

  const schedulePlugins = platform.kind === 'ready' ? platform.schedules.map(row => row.plugin_id) : [];
  const visibleSchedules = platform.kind === 'ready'
    ? (activePlugin ? platform.schedules.filter(row => row.plugin_id === activePlugin) : platform.schedules)
    : [];
  const accountPlugins = [...new Set(index.accounts.map(row => row.plugin_id))].sort();
  const pluginOptions = [...new Set([...accountPlugins, ...schedulePlugins])].sort();
  const availableForNew = platform.kind === 'ready' ? accountPlugins.filter(id => !schedulePlugins.includes(id)) : [];
  const canSave = platform.kind === 'ready' && !!editing?.plugin_id &&
    (editing.revision !== null || availableForNew.includes(editing.plugin_id));
  const defaultNewPlugin = activePlugin && availableForNew.includes(activePlugin) ? activePlugin : (availableForNew[0] ?? '');

  const enabled = scoped.filter(row => ENABLED_STATES.includes(readCheckinSchedule(row).state));
  const rest = scoped.filter(row => !ENABLED_STATES.includes(readCheckinSchedule(row).state));
  const masterOn = readMasterEnabled(index);
  const participationOff = scoped.filter(row => !participates(row)).length;

  return <section className="ck-task-panel" aria-label={t('定时签到')}>
    <CheckinMasterSwitch index={index} onChanged={onChanged} />
    <header className="ck-task-head">
      <div>
        <h2>{t('定时签到')}</h2>
        <span className="ck-task-summary">{t('平台级计划 {{plans}} 个 · 账号级已开启 {{n}} 个', { plans: visibleSchedules.length, n: enabled.length })}</span>
      </div>
      <Button size="sm" disabled={busy || availableForNew.length === 0}
        onClick={() => setEditing({ plugin_id: defaultNewPlugin, cron: '0 8 * * *', timezone: 'Asia/Shanghai', enabled: false, revision: null })}>
        {t('新建平台级计划')}
      </Button>
    </header>
    <p className="ck-task-lead">{t('保存平台计划时会尝试更新该插件当时符合条件的账号；后来添加的账号不会自动继承。可在「账号计划覆盖」核对每个账号。')}</p>
    {!masterOn && <p role="status" className="ck-warn">{t('自动执行总开关已关闭：计划配置保留，但不会按计划派发；开启总开关后恢复。手动单签与批量执行不受影响。')}</p>}
    {participationOff > 0 && <p role="status" className="ck-account-time">{t('{{n}} 个账号已关闭参与签到，定时与批量会跳过。', { n: participationOff })}</p>}
    {!index.hostAvailable && <p role="status" className="ck-warn">{t('运行器未就绪：不会执行签到')}</p>}
    {notice && <p role="alert" className="ck-warn">{notice}</p>}

    <PlanOverview key={reloadToken} index={index} scope={activePlugin} />

    {editing && (
      <form className="ck-platform-form" onSubmit={event => { event.preventDefault(); saveDraft(); }}>
        <h3>{editing.revision === null ? t('新建平台级计划') : t('编辑平台级计划')}</h3>
        <Select label={t('平台（provider 插件）')} value={editing.plugin_id} disabled={busy || editing.revision !== null}
          onChange={event => setEditing({ ...editing, plugin_id: event.target.value })}>
          {(editing.revision === null ? availableForNew : pluginOptions).map(id => <option key={id} value={id}>{id}</option>)}
        </Select>
        <Input label={t('签到计划（Cron）')} value={editing.cron} disabled={busy} spellCheck={false}
          onChange={event => setEditing({ ...editing, cron: event.target.value })} />
        <Input label={t('计划时区')} value={editing.timezone} disabled={busy} spellCheck={false}
          onChange={event => setEditing({ ...editing, timezone: event.target.value })} />
        <label className="ck-platform-toggle">
          <Switch checked={editing.enabled} onChange={value => setEditing({ ...editing, enabled: value })} ariaLabel={t('启用平台级计划')} />
          <span>{t('启用自动签到')}</span>
        </label>
        <p className="ck-warn">{t('保存平台级计划可能覆盖该插件已有的账号级计划。请先核对实际账号计划总览。')}</p>
        <div className="ck-platform-actions">
          <Button size="sm" loading={busy} disabled={busy || !canSave} type="submit">{t('保存')}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{t('取消')}</Button>
        </div>
      </form>
    )}

    {platform.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
    {platform.kind === 'error' && (
      <p role="alert">{t('无法读取平台级签到计划。')}
        <Button size="xs" variant="outline" onClick={() => setReloadToken(value => value + 1)}>{t('重试')}</Button>
      </p>
    )}
    {activePlugin && onSelectPlugin && (
      <div className="ck-platform-actions">
        <span className="ck-task-summary">{activePlugin}</span>
        <Button size="xs" variant="ghost" onClick={() => onSelectPlugin('')}>{t('查看全部平台')}</Button>
      </div>
    )}
    {platform.kind === 'ready' && (visibleSchedules.length === 0
      ? <EmptyState message={t('暂无平台级签到计划。')} />
      : <ul className="ck-platform-list">{visibleSchedules.map(schedule => <li key={schedule.plugin_id} className="ck-platform-card">
        <div className="ck-platform-head">
          <strong>{schedule.plugin_id}</strong>
          <Badge tone={schedule.enabled ? 'success' : 'neutral'}>{schedule.enabled ? t('已启用') : t('已关闭')}</Badge>
          <code>{schedule.cron}</code>
          <span>{schedule.timezone}</span>
          <span className="ck-schedule-updated">{t('更新于 {{time}}', { time: formatTime(schedule.updated_utc_ms, i18n?.language) })} · rev {schedule.revision}</span>
        </div>
        <p className="ck-platform-summary">
          {schedule.summary && schedule.summary.unknown_today !== undefined ? t('账号 {{total}} 个 · 已开启 {{enabled}} · 今日已签 {{done}} · 待人工 {{manual}} · 失败 {{failed}} · 待签 {{pending}}', {
            total: schedule.summary.accounts_total,
            enabled: schedule.summary.accounts_enabled,
            done: schedule.summary.done_today,
            manual: schedule.summary.manual_today,
            failed: schedule.summary.failed_today,
            pending: schedule.summary.pending_today,
          }) : t('状态未知')}
          {Boolean(schedule.summary?.unknown_today) && <> · {t('状态未知')} {schedule.summary?.unknown_today}</>}
        </p>
        <div className="ck-platform-actions">
          <Switch checked={schedule.enabled} disabled={busy} ariaLabel={t('启停平台级计划 {{name}}', { name: schedule.plugin_id })}
            onChange={() => toggle(schedule)} />
          <Button size="xs" variant="outline" disabled={busy}
            onClick={() => setEditing({ plugin_id: schedule.plugin_id, cron: schedule.cron, timezone: schedule.timezone, enabled: schedule.enabled, revision: schedule.revision })}>
            {t('编辑')}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy}
            aria-expanded={detail?.plugin_id === schedule.plugin_id}
            onClick={() => toggleResults(schedule.plugin_id)}>{t('结果明细')}</Button>
          <Link className="underline" to={`/channels/checkins?tab=records&plugin=${encodeURIComponent(schedule.plugin_id)}`}>{t('查看签到记录')}</Link>
          <Button size="xs" variant="ghost" disabled={busy} className="btn-danger-text"
            onClick={() => remove(schedule)}>{t('删除')}</Button>
        </div>
        <PlatformPlanCoverage key={JSON.stringify([activePlugin, schedule.plugin_id, schedule.revision, reloadToken])}
          schedule={schedule} index={index} />
        {detail?.plugin_id === schedule.plugin_id && (
          <div className="ck-platform-detail">
            {detail.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
            {detail.kind === 'error' && <p role="alert">{t('无法读取结果明细。')}</p>}
            {detail.kind === 'ready' && (detail.rows.length === 0
              ? <p>{t('该平台暂无账号。')}</p>
              : <ul className="ck-schedule-list">{detail.rows.map(row => <li key={row.account_id} className="ck-schedule-line">
                <span className="ck-schedule-name break-all"><code>{row.account_id}</code></span>
                <Badge tone={row.plan.auto_enabled ? 'success' : 'neutral'}>{row.plan.auto_enabled ? t('已启用') : t('已关闭')}</Badge>
                {!row.account_active && <Badge>{t('已撤销')}</Badge>}
                {row.latest
                  ? <>
                    <Badge tone={row.latest.status === 'confirmed' ? 'success' : row.latest.status === 'rejected' ? 'danger' : 'warning'}>
                      {checkinOccurrenceLabel(row.latest.status, t)}
                    </Badge>
                    <span className="ck-account-time">{row.latest.occurrence_day} · {formatShort(row.latest.claimed_utc_ms)}</span>
                    {row.latest.verification && <span className="ck-account-time">{checkinVerificationLabel(row.latest.verification.outcome, t)}</span>}
                  </>
                  : <span className="ck-account-time">{t('暂无签到记录')}</span>}
                <span className="ck-account-time">{t('历史 {{n}} 条', { n: row.history_count })}</span>
              </li>)}</ul>)}
          </div>
        )}
      </li>)}</ul>)}

    {applyResults && (
      <div className="ck-platform-apply" role="status">
        <strong>{t('应用结果：{{ok}} / {{total}} 个账号成功', { ok: applyResults.filter(row => row.ok).length, total: applyResults.length })}</strong>
        {applyResults.some(row => !row.ok) && (
          <ul>{applyResults.filter(row => !row.ok).map(row => <li key={row.account_id}>
            <code>{row.account_id}</code> · {applyOutcomeText(row.outcome)}
          </li>)}</ul>
        )}
      </div>
    )}

    <hr className="ck-schedule-sep" />
    <h3>{t('账号级计划')}</h3>
    <p className="ck-task-lead">{t('定时签到由管理员为已确认支持签到的账号单独开启，默认关闭。点账号可编辑计划。')}</p>
    {enabled.length === 0
      ? <EmptyState message={t('暂无已开启定时签到的账号')} />
      : <ul className="ck-schedule-list">{enabled.map(row => <ScheduleLine key={row.account_id} row={row} activePlugin={activePlugin} />)}</ul>}
    {rest.length > 0 && <details className="ck-schedule-rest">
      <summary>{t('未开启计划的账号')}（{rest.length}）</summary>
      <ul className="ck-schedule-list">{rest.map(row => <ScheduleLine key={row.account_id} row={row} activePlugin={activePlugin} />)}</ul>
    </details>}
    <footer className="ck-task-foot">{t('这里只管理签到计划；补签与联机核验在「定时补签」页。')}</footer>
  </section>;
}

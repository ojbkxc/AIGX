import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { updateCheckinMakeup, validMakeupTime, type MakeupRule } from '../../api/checkinSettings';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import { Badge, Button, Input, Modal, Switch } from '../../components/ui';
import type { CheckinAccount, CheckinIndex } from './types';

type Props = {
  index: CheckinIndex;
  defaults: MakeupRule;
  scope: string;
  stale: boolean;
  onChanged?: (settings?: CheckinIndex['settings']) => void;
};

type Draft = { plugin?: string; revision: number; enabled: boolean; time: string; gap: string; inherit: boolean };
type Group = { plugin: string; main: string; timezone: string; end?: number; count: number };

const clock = (n: number) => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');

function batches(accounts: CheckinAccount[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of accounts) {
    if (!row.account_active || row.checkin_enabled === false || row.capability.state !== 'supported') continue;
    const plan = readCheckinSchedule(row);
    if (plan.state !== 'legacy_active' && plan.state !== 'window_active') continue;
    let end = plan.windowEnd;
    let main = plan.windowText ?? plan.cron ?? '';
    if (plan.cron) {
      const parts = plan.cron.trim().split(/\s+/);
      if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])
        && Number(parts[0]) < 60 && Number(parts[1]) < 24) {
        end = Number(parts[0]) + Number(parts[1]) * 60;
        if (parts.slice(2).join(' ') === '* * *') main = clock(end);
      }
    }
    const key = JSON.stringify([row.plugin_id, main, plan.timezone]);
    const batch = groups.get(key);
    if (batch) batch.count += 1;
    else groups.set(key, { plugin: row.plugin_id, main, timezone: plan.timezone ?? '', end, count: 1 });
  }
  return Array.from(groups.values()).sort((a, b) => (a.end ?? 1440) - (b.end ?? 1440));
}

function Preview({ groups, time, gap, enabled }: { groups: Group[]; time: string; gap: number; enabled: boolean }) {
  const { t } = useTranslation();
  const [h, m] = time.split(':').map(Number);
  if (!groups.length) return <p className="ck-task-lead">{t('暂无启用的主签到计划')}</p>;
  return <div className="ck-makeup-preview">
    <table>
      <thead><tr><th>{t('平台批次')}</th><th>{t('主签到时段')}</th><th>{t('预计补签')}</th></tr></thead>
      <tbody>{groups.map(group => {
        const at = group.end === undefined ? undefined : Math.max(h * 60 + m, group.end + Math.max(1, gap));
        return <tr key={JSON.stringify([group.plugin, group.main, group.timezone])}>
          <td>{group.plugin}<small>{t('{{n}} 个账号', { n: group.count })}</small></td>
          <td>{group.main}<small>{group.timezone}</small></td>
          <td>{!enabled ? t('已关闭') : at === undefined ? t('多时刻计划不补签')
            : at >= 1440 ? t('跨日跳过') : <strong>{clock(at)}</strong>}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

export default function MakeupPlans({ index, defaults, scope, stale, onChanged }: Props) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const platforms = index.settings.makeup_platforms;
  const groups = useMemo(() => batches(index.accounts), [index.accounts]);
  const byPlatform = useMemo(() => {
    const map = new Map<string, Group[]>();
    for (const group of groups) {
      const rows = map.get(group.plugin) ?? [];
      rows.push(group);
      map.set(group.plugin, rows);
    }
    for (const [name, override] of Object.entries(platforms ?? {})) {
      if (override.rule && !map.has(name)) map.set(name, []);
    }
    return map;
  }, [groups, platforms]);
  const inherited = groups.filter(group => !platforms?.[group.plugin]?.rule);
  const defaultLabel = t('全平台默认设置');
  const open = (plugin?: string, enabled?: boolean, inherit = false) => {
    const rule = (plugin && !inherit && platforms?.[plugin]?.rule) || defaults;
    setEdit({ plugin, revision: defaults.revision, enabled: enabled ?? rule.enabled,
      time: rule.time, gap: String(rule.gap_minutes), inherit });
    setError('');
    setNotice('');
  };
  const conflict = edit && (edit.revision !== defaults.revision || (edit.plugin && !platforms));
  const valid = edit && validMakeupTime(edit.time) && /^\d+$/.test(edit.gap) && Number(edit.gap) <= 120;
  const save = async () => {
    if (!edit || !valid || stale || conflict || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const saved = await updateCheckinMakeup(controller.signal, {
        plugin: edit.plugin, inherit: edit.inherit, enabled: edit.enabled, time: edit.time,
        gap_minutes: Number(edit.gap), expected_revision: edit.revision, confirm: edit.inherit || edit.enabled,
      });
      if (controller.signal.aborted) return;
      setEdit(null);
      setNotice(t('已保存补签设置。'));
      onChanged?.(saved);
    } catch (err) {
      if (controller.signal.aborted) return;
      const status = err && typeof err === 'object' && 'status' in err ? err.status : undefined;
      setError(status === 409 ? t('设置已变化，请关闭并重新打开。') : t('保存未确认，请刷新后核对。'));
      onChanged?.();
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const card = (plugin?: string) => {
    const custom = plugin ? platforms?.[plugin]?.rule : null;
    const rule = custom ?? defaults;
    const label = plugin ?? defaultLabel;
    const rows = plugin ? byPlatform.get(plugin) ?? [] : inherited;
    return <div className="ck-platform-card" key={plugin ? 'p-' + plugin : 'defaults'}>
      <div className="ck-task-head">
        <div className="ck-platform-head">
          <strong className="break-all">{label}</strong>
          {plugin && <Badge>{custom ? t('独立设置') : t('跟随默认')}</Badge>}
          <Badge tone={rule.enabled ? 'success' : 'neutral'}>{rule.enabled ? t('补签已开启') : t('补签已关闭')}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Switch ariaLabel={t('{{name}} 定时补签开关', { name: label })} disabled={busy || stale} checked={rule.enabled}
            onChange={enabled => open(plugin, enabled)} />
          <Button size="sm" variant="outline" disabled={busy || stale} onClick={() => open(plugin)}>{t('设置补签')}</Button>
          {custom && <Button size="sm" variant="ghost" disabled={busy || stale} onClick={() => open(plugin, undefined, true)}>{t('恢复默认')}</Button>}
        </div>
      </div>
      {!plugin && <p className="ck-task-lead">{t('仅影响跟随默认设置的平台。单独设置的平台保持不变。')}</p>}
      {rule.enabled && <p className="ck-task-lead">{t('每天核对一次，主签到时段结束后等待 {{gap}} 分钟，补签不早于 {{time}}。', { gap: Math.max(1, rule.gap_minutes), time: rule.time })}</p>}
      {(plugin || !platforms) && <Preview groups={rows} enabled={rule.enabled} time={rule.time} gap={rule.gap_minutes} />}
    </div>;
  };
  const suffix = scope ? '&plugin=' + encodeURIComponent(scope) : '';
  return <>
    <div className="ck-task-head">
      <h2>{t('定时补签')}</h2>
      <div className="flex flex-wrap gap-3">
        <Link className="ck-empty-link" to={'/channels/checkins?tab=schedule' + suffix}>{t('管理定时签到')}</Link>
        <Link className="ck-empty-link" to={'/channels/checkins?tab=records' + suffix}>{t('查看签到记录')}</Link>
      </div>
    </div>
    <p className="ck-task-lead">{t('仅补当天错过主签到、尚未提交且上游确认未签的账号。时间按计划时区显示，跨日跳过。')}</p>
    {!index.settings.auto_enabled && <p className="ck-warn">{t('自动执行总开关已关闭，所有补签计划已暂停。')}</p>}
    {!index.hostAvailable && <p className="ck-warn">{t('签到运行环境不可用，当前不会执行补签。')}</p>}
    {notice && <p role="status">{notice}</p>}
    {!scope && card()}
    {platforms && (scope ? card(scope) : Array.from(byPlatform.keys()).sort().map(name => card(name)))}
    {scope && !platforms && <p className="ck-task-lead">{t('当前后端仅支持全平台默认设置。')}</p>}
    <hr className="ck-schedule-sep" />
    {edit && <Modal open disabledClose={busy} size="md" title={edit.inherit ? t('恢复默认') : t('设置补签')}
      onClose={() => setEdit(null)}
      footer={<>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEdit(null)}>{t('取消')}</Button>
        <Button size="sm" disabled={busy || !valid || stale || Boolean(conflict)} loading={busy} onClick={() => void save()}>
          {edit.inherit ? t('确认恢复默认') : edit.enabled ? t('确认启用补签') : t('确认关闭补签')}
        </Button>
      </>}>
      <div className="ck-makeup-editor">
        <div className="ck-task-head">
          <strong className="break-all">{edit.plugin ?? defaultLabel}</strong>
          <label className="flex items-center gap-2">{t('启用定时补签')}
            <Switch ariaLabel={t('启用定时补签')} checked={edit.enabled} disabled={busy || edit.inherit}
              onChange={enabled => setEdit({ ...edit, enabled })} />
          </label>
        </div>
        {!edit.plugin && <p className="ck-task-lead">{t('仅影响跟随默认设置的平台。单独设置的平台保持不变。')}</p>}
        <div className="ck-makeup-fields">
          <Input type="number" min={0} max={120} step={1} label={t('结束后等待（分钟）')}
            value={edit.gap} disabled={busy || !edit.enabled || edit.inherit} onChange={e => setEdit({ ...edit, gap: e.target.value })} />
          <Input type="time" label={t('补签不早于')} value={edit.time} disabled={busy || !edit.enabled || edit.inherit}
            onChange={e => setEdit({ ...edit, time: e.target.value })} />
        </div>
        <p className="ck-task-lead">{t('按较晚的时间执行，至少间隔 1 分钟。修改后从下一次主签到开始生效。')}</p>
        {valid ? <Preview groups={edit.plugin ? byPlatform.get(edit.plugin) ?? [] : inherited}
          enabled={edit.enabled} time={edit.time} gap={Number(edit.gap)} />
          : <p role="alert">{t('请选择时间，间隔须为 0 到 120 的整数。')}</p>}
        {(stale || conflict || error) && <p className="ck-warn" role="alert">
          {stale ? t('刷新失败，显示上次数据') : conflict ? t('设置已变化，请关闭并重新打开。') : error}
        </p>}
      </div>
    </Modal>}
  </>;
}

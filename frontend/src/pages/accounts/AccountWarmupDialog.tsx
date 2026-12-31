import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Select from '../../components/ui/Select';
import Modal from '../../components/ui/Modal';
import type { MaintenanceDetailView, MaintenanceRunView } from '../../types';
import { failureStatus, getWarmup, getWarmupRun, listProviderAccounts, saveWarmup, startWarmup } from './api';
import { batchAccountName, readBatchAccountMask } from './batchAccountIdentity';
import { readAccountList, type Account } from './types';
import { maintenanceMessage } from '../maintenance/format';
import {
  belongsTo, rank, sameTarget, uniqueTarget, validPlan,
  type Schedule, type ScheduleMode, type WarmupOptions, type WarmupPlan, type WarmupTarget, type WindowTarget,
} from './warmup';
import './warmup.css';

interface Props {
  selection?: Account[];
  masked?: boolean;
  ordinals?: ReadonlyMap<string, number>;
  automatic?: boolean;
  onClose: () => void;
  onUpdated: () => void;
}
type Choice = { account: Account; name: string; models: WarmupTarget[] };
type Loaded = { options: WarmupOptions; choices: Choice[]; excluded: number };

function choicesFor(accounts: Account[], options: WarmupOptions, masked: boolean, ordinals?: Props['ordinals']) {
  const byId = new Map<string, WarmupTarget[]>();
  for (const target of options.targets) {
    const list = byId.get(target.accountId) ?? [];
    list.push(target);
    byId.set(target.accountId, list);
  }
  const choices: Choice[] = [];
  for (const [index, account] of accounts.entries()) {
    const models = byId.get(account.id)?.filter(target => belongsTo(target, account));
    if (!models?.length) continue;
    models.sort((a, b) => rank(a.modelId) - rank(b.modelId) || a.modelId.length - b.modelId.length ||
      a.modelId.localeCompare(b.modelId) || a.publicModel.localeCompare(b.publicModel));
    const name = batchAccountName(account, masked, ordinals?.get(account.id) ?? index + 1);
    choices.push({ account, name, models });
  }
  return { options, choices, excluded: accounts.length - choices.length };
}

export default function AccountWarmupDialog(props: Props) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState(false);
  const [initial] = useState(() => ({ selection: props.selection, ordinals: props.ordinals, masked: props.masked ?? readBatchAccountMask() }));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      getWarmup(signal),
      initial.selection ?? listProviderAccounts(signal).then(result => readAccountList(result.accounts).accounts),
    ]).then(([options, accounts]) => {
      if (!signal.aborted) setLoaded(choicesFor(accounts, options, initial.masked, initial.ordinals));
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [initial]);
  if (loaded) return <WarmupForm {...props} {...loaded} />;
  return <Modal open onClose={props.onClose} title={t('账号预热')}>
    {failed ? <p role="alert">{t('无法读取预热配置，请检查权限和网关版本。')}</p>
      : <p role="status">{t('正在加载预热配置…')}</p>}
  </Modal>;
}

function initialPlan(choices: Choice[], selectDefaults: boolean): WarmupPlan {
  return {
    targets: selectDefaults ? choices.map(c => c.models[0]) : [],
    prompt: '你好', onlyFullWindow: true, windowTarget: 'weekly', scheduleMode: 'weekly',
    weeklyDays: [1], runTime: '08:00', everyDays: 1, everyHours: 5, cooldownHours: 4,
  };
}

const modelLabel = (model: WarmupTarget) =>
  model.publicModel === model.modelId ? model.modelId : model.publicModel + ' → ' + model.modelId;

function WarmupForm({ selection, choices, excluded, automatic, options, onClose, onUpdated }: Props & Loaded) {
  const { t } = useTranslation();
  const { schedule } = options;
  const previous = automatic ? schedule.plan : null;
  const [plan, setPlan] = useState<WarmupPlan>(() => previous ?
    { ...previous, targets: previous.targets.filter(target => choices.some(c => c.models.some(model => sameTarget(target, model)))) }
    : initialPlan(choices, !!selection));
  const [missing] = useState(() => (previous?.targets.length ?? 0) - plan.targets.length);
  const [enabled, setEnabled] = useState(!automatic || schedule.enabled);
  const [confirm, setConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [run, setRun] = useState<MaintenanceRunView>();
  const [result, setResult] = useState<MaintenanceDetailView>();
  const [saved, setSaved] = useState<Schedule>();
  const [error, setError] = useState('');
  const [provider, setProvider] = useState('');
  const [search, setSearch] = useState('');
  const controller = useRef<AbortController | null>(null);
  const update = useRef(onUpdated);
  useEffect(() => { update.current = onUpdated; }, [onUpdated]);
  useEffect(() => () => controller.current?.abort(), []);

  const patch = (changes: Partial<WarmupPlan>) => setPlan(current => ({ ...current, ...changes }));
  const targets = plan.targets;
  const selected = new Map(targets.map(target => [uniqueTarget(target), target]));
  const visible = choices.filter(c => (!provider || c.account.provider === provider) &&
    [c.name, c.account.provider, ...c.models.map(modelLabel)].some(text => text.toLowerCase().includes(search.trim().toLowerCase())));
  const tenant = targets[0]?.tenantId;
  const mixed = targets.some(target => target.tenantId !== tenant);
  const valid = enabled ? options.ready && (automatic || !options.running) && targets.length <= options.maxSteps && validPlan(plan) : schedule.enabled;
  const done = !!(run || saved || error);
  const names = new Map(choices.map(c => [c.account.id, c.name]));
  const title = automatic ? t('账号预热配置') : t('账号预热');
  const action = automatic ? enabled ? t('保存并开启自动预热') : t('关闭自动预热') : t('确认发送');

  const pollError = t('预热结果未确认，请查看维护记录，避免重复发送。');
  useEffect(() => {
    if (!run) return;
    const watch = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const detail = await getWarmupRun(watch.signal, run, targets);
        if (watch.signal.aborted) return;
        if (detail.status === 'running') {
          timer = window.setTimeout(poll, 2000);
        } else {
          setResult(detail);
          update.current();
        }
      } catch {
        if (!watch.signal.aborted) setError(pollError);
      }
    };
    void poll();
    return () => { watch.abort(); window.clearTimeout(timer); };
  }, [run, targets, pollError]);

  async function submit() {
    if (!confirm || !valid || controller.current || done) return;
    const request = new AbortController();
    controller.current = request;
    setSubmitting(true);
    const timeout = window.setTimeout(() => request.abort(), 30_000);
    try {
      if (automatic) {
        const receipt = await saveWarmup(request.signal, schedule.revision, enabled ? plan : null);
        if (!request.signal.aborted) { setSaved(receipt); update.current(); }
      } else {
        const { prompt, onlyFullWindow, windowTarget } = plan;
        const receipt = await startWarmup(request.signal, options.requestId, { targets, prompt, onlyFullWindow, windowTarget });
        if (!request.signal.aborted) { setRun(receipt); update.current(); }
      }
    } catch (err) {
      setError(failureStatus(err) === 409 ? t('预热任务或配置已变化，请关闭后重新核对。') :
        automatic ? t('排期保存未确认，请重新打开核对。') : t('预热结果未确认，请查看维护记录，避免重复发送。'));
    } finally {
      window.clearTimeout(timeout);
      setSubmitting(false);
    }
  }

  return <Modal open size="xl" title={title} onClose={onClose} disabledClose={submitting} closeOnOverlayClick={false}
    footer={<>
      {!done && !confirm && <span className="wu-count">{t('已选 {{count}} 项', { count: targets.length })}</span>}
      <Button variant="outline" disabled={submitting} onClick={confirm && !done ? () => setConfirm(false) : onClose}>
        {confirm && !done ? t('返回修改') : t('关闭')}
      </Button>
      {!done && <Button disabled={!valid || submitting} onClick={() => confirm ? void submit() : setConfirm(true)}>
        {submitting ? t('提交中…') : confirm ? action : t('核对预热设置')}
      </Button>}
    </>}>
    <div className="wu">
      {error ? <p role="alert">{error}</p> : saved ? <p role="status">
        {saved.enabled ? t('自动预热已开启') : t('自动预热已关闭')}
        {saved.nextRunAt && <> · {t('下次检查')} {new Date(saved.nextRunAt).toLocaleString()}</>}
      </p> : run ? <>
        <p role="status">{result ? result.status === 'interrupted' ? t('预热中断，请核对额度后再决定是否重发。') :
          t('收到回复 {{ok}} 项，跳过 {{skipped}} 项，失败 {{failed}} 项', {
            ok: result.refreshed, skipped: result.skipped, failed: result.failed,
          }) : <><Loader2 size={15} /> {t('预热已受理，关闭后可在维护记录查看进度。')}</>}</p>
        <code>{run.id}</code>
        {result && result.status !== 'interrupted' && <ol className="wu-list">{result.results.map((item, i) =>
          <li key={i}><strong>{names.get(targets[i].accountId)} · {item.warmupModel}</strong>
            <span>{item.status === 'refreshed' ? t('已收到回复') : item.status === 'skipped' ? t('跳过') : t('失败')}</span>
            <small>{item.message && maintenanceMessage(t, item.message)}</small></li>)}</ol>}
      </> : confirm ? <>
        <strong>{action}</strong>
        {enabled ? <>
          <p className="wu-warning">{automatic ? t('预计每轮最多发送 {{count}} 次真实对话，可能消耗上游额度。不会切换账号或自动重试。', { count: targets.length }) :
            t('最多发送 {{count}} 次真实对话，可能消耗上游额度。不会切换账号或自动重试。', { count: targets.length })}</p>
          {automatic && <ScheduleSummary plan={plan} offset={schedule.serverOffset} />}
          <p>{plan.onlyFullWindow ? t('仅预热满额未计时窗口') + ' · ' + windowLabel(plan.windowTarget, t) : t('不检查满额状态')}</p>
          <p>{t('预热提示词')} · <code>{plan.prompt}</code></p>
          <ol className="wu-list">{targets.map(target => <li key={uniqueTarget(target)}>
            <strong>{target.provider} · {names.get(target.accountId)}</strong><span>{modelLabel(target)}</span></li>)}</ol>
        </> : <p>{t('关闭后将停止后续排期，已经发出的请求无法撤回。')}</p>}
      </> : <>
        {automatic && <label className="wu-switch"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          {t('开启自动预热')}</label>}
        {!options.ready && <p role="alert">{t('当前运行器不支持指定账号预热或尚未就绪。')}</p>}
        {!automatic && options.running && <p role="alert">{t('账号预热正在执行，请稍后再试。')}</p>}
        {!enabled ? <p>{t('关闭后不影响在账号页手动预热')}</p> : <div className="wu-layout">
          <div className="wu-fields">
            <label className="wu-switch"><input type="checkbox" checked={plan.onlyFullWindow}
              disabled={automatic && plan.scheduleMode === 'on_reset'} onChange={e => patch({ onlyFullWindow: e.target.checked })} />
              {t('仅预热满额未计时窗口')}</label>
            {plan.onlyFullWindow && <Select label={t('预热目标窗口')} value={plan.windowTarget}
              onChange={e => patch({ windowTarget: e.target.value as WindowTarget })}>
              {(['weekly','5h','either'] as const).map(value => <option key={value} value={value}>{windowLabel(value, t)}</option>)}
            </Select>}
            <Input label={t('预热提示词')} value={plan.prompt} maxLength={200} onChange={e => patch({ prompt: e.target.value })} />
            {automatic && <ScheduleFields plan={plan} patch={patch} offset={schedule.serverOffset} />}
            <small>{t('每项发送一条短对话，可能消耗上游额度。请勿填写敏感信息。')}</small>
          </div>
          <div className="wu-fields">
            <strong>{t('账号与预热模型')}</strong>
            <div className="wu-filter">
              <Select aria-label={t('提供商')} value={provider} onChange={e => setProvider(e.target.value)}>
                <option value="">{t('全部提供商')}</option>
                {[...new Set(choices.map(c => c.account.provider))].map(p => <option key={p} value={p}>{p}</option>)}
              </Select>
              <Input aria-label={t('搜索账号或模型')} placeholder={t('搜索账号或模型')} value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <div className="wu-tools">
              <Button size="xs" variant="outline" disabled={!visible.length}
                onClick={() => patch({ targets: visible.map(c => c.models[0]) })}>{t('仅选当前列表的轻量模型')}</Button>
              <Button size="xs" variant="ghost" disabled={!targets.length} onClick={() => patch({ targets: [] })}>{t('清空选择')}</Button>
            </div>
            {excluded > 0 && <small>{t('已排除 {{count}} 个不可用或没有已发布对话模型的账号。', { count: excluded })}</small>}
            {missing > 0 && <p role="alert">{t('原排期中 {{count}} 项已失效，请重新选择后核对。', { count: missing })}</p>}
            {mixed && <p role="alert">{t('一次只能选择同一租户的账号。')}</p>}
            {targets.length > options.maxSteps && <p role="alert">{t('每批最多 {{count}} 项', { count: options.maxSteps })}</p>}
            {!visible.length ? <p>{t('没有可预热的启用账号')}</p> : <div className="wu-list">
              {visible.map(({ account, name, models }) =>
                <details key={account.id} open={visible.length === 1}>
                  <summary>{name} · {account.provider}
                    <small>{models.filter(m => selected.get(uniqueTarget(m))?.publicModel === m.publicModel).map(m => m.publicModel).join(' · ') || t('未选择')}</small>
                  </summary>
                  {models.map(model => {
                    const key = uniqueTarget(model);
                    const checked = selected.get(key)?.publicModel === model.publicModel;
                    return <label className="wu-switch" key={JSON.stringify([key, model.publicModel])}>
                      <input type="checkbox" checked={checked} onChange={() => {
                        const next = targets.filter(row => uniqueTarget(row) !== key);
                        patch({ targets: checked ? next : [...next, model] });
                      }} />{modelLabel(model)}
                    </label>;
                  })}
                </details>)}
            </div>}
          </div>
        </div>}
      </>}
    </div>
  </Modal>;
}

function windowLabel(value: WindowTarget, t: (s: string) => string) {
  if (value === 'weekly') return t('每周窗口');
  if (value === '5h') return t('5 小时窗口');
  return t('每周或 5 小时');
}

type ScheduleProps = { plan: WarmupPlan; offset: string };

function ScheduleSummary({ plan, offset }: ScheduleProps) {
  const { t } = useTranslation();
  const days = [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')];
  const label = plan.scheduleMode === 'hourly' ? t('每 {{count}} 小时', { count: plan.everyHours }) :
    plan.scheduleMode === 'on_reset' ? t('满额触发，冷却 {{count}} 小时', { count: plan.cooldownHours }) :
    (plan.scheduleMode === 'daily' ? t('每 {{count}} 天', { count: plan.everyDays }) :
      plan.weeklyDays.map(i => days[i]).join(' / ')) + ' · ' + plan.runTime + ' (UTC' + offset + ')';
  return <p>{label}</p>;
}

function ScheduleFields({ plan, offset, patch }: ScheduleProps & { patch: (changes: Partial<WarmupPlan>) => void }) {
  const { t } = useTranslation();
  const days = [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')];
  return <>
    <Select label={t('执行周期')} value={plan.scheduleMode}
      onChange={e => patch({
        scheduleMode: e.target.value as ScheduleMode, ...(e.target.value === 'on_reset' && { onlyFullWindow: true }),
        everyDays: Number.isInteger(plan.everyDays) && plan.everyDays > 0 && plan.everyDays <= 30 ? plan.everyDays : 1,
        everyHours: Number.isInteger(plan.everyHours) && plan.everyHours > 0 && plan.everyHours <= 168 ? plan.everyHours : 5,
        cooldownHours: Number.isInteger(plan.cooldownHours) && plan.cooldownHours > 0 && plan.cooldownHours <= 168 ? plan.cooldownHours : 4,
        runTime: plan.runTime || '08:00',
      })}>
      <option value="weekly">{t('按周')}</option><option value="daily">{t('按天')}</option>
      <option value="hourly">{t('按小时')}</option><option value="on_reset">{t('满额触发')}</option>
    </Select>
    {plan.scheduleMode === 'weekly' && <div className="wu-days">{[1,2,3,4,5,6,0].map(i =>
      <Button size="xs" key={i} aria-pressed={plan.weeklyDays.includes(i)}
        variant={plan.weeklyDays.includes(i) ? 'primary' : 'outline'}
        onClick={() => patch({ weeklyDays: plan.weeklyDays.includes(i) ? plan.weeklyDays.filter(d => d !== i) : [...plan.weeklyDays, i] })}>
        {days[i]}</Button>)}</div>}
    {plan.scheduleMode === 'daily' && <Input label={t('间隔天数')} type="number" min={1} max={30}
      value={plan.everyDays || ''} onChange={e => patch({ everyDays: Number(e.target.value) })} />}
    {plan.scheduleMode === 'hourly' && <Input label={t('间隔小时数')} type="number" min={1} max={168}
      value={plan.everyHours || ''} onChange={e => patch({ everyHours: Number(e.target.value) })} />}
    {plan.scheduleMode === 'on_reset' && <>
      <Input label={t('冷却小时数')} type="number" min={1} max={168}
        value={plan.cooldownHours || ''} onChange={e => patch({ cooldownHours: Number(e.target.value) })} />
      <small>{t('依赖最近一小时的额度快照，发送前会重新查询。请先为账号启用定时额度查询。')}</small>
    </>}
    {(plan.scheduleMode === 'weekly' || plan.scheduleMode === 'daily') &&
      <Input label={t('服务器时间') + ' (UTC' + offset + ')'} type="time" value={plan.runTime} onChange={e => patch({ runTime: e.target.value })} />}
    {plan.scheduleMode === 'weekly' && !plan.weeklyDays.length && <p role="alert">{t('请至少选择一天。')}</p>}
    {(!Number.isInteger(plan.everyDays) || plan.everyDays < 1 || plan.everyDays > 30 ||
      [plan.cooldownHours, plan.everyHours].some(n => !Number.isInteger(n) || n < 1 || n > 168)) &&
      <p role="alert">{t('间隔为 1 至 30 天，小时数为 1 至 168。')}</p>}
    <small>{t('保存排期会保存提示词。新账号不会自动加入。')}</small>
  </>;
}

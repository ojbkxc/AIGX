import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui';

type Identity = {
  account_id: string; account_active: boolean; account_revision: number;
  plugin_id: string; plugin_version: string; package_digest: string;
};
type Read = (signal: AbortSignal, path: string) => Promise<Record<string, unknown>>;
const preview: Record<string, string> = {
  eligible: '符合本地预检条件',
  already_claimed: '当日已有记录，不代表已签到成功',
  account_inactive: '账号已撤销', authority_changed: '账号或原包已变更',
  capability_not_observed: '尚无能力记录', provider_info_not_recorded: '尚无能力记录',
  runtime_unavailable: '运行器未就绪',
  claims_only_not_checkin: '插件仅声明积分/奖励领取，不提供每日签到。',
  provider_declares_no_checkin: '插件声明不提供签到。',
  not_provider_checkin_contract: '此插件类型不提供上游签到。',
  upstream_rejected: '上游版本已拒绝此插件，不支持签到。',
};
const schedule: Record<string, string> = {
  not_available: '不可用', not_configured: '未配置', configured_disabled: '已配置，未启用',
  calendar_window_enabled: '已启用本地日期窗口', legacy_cron_enabled: '已启用旧版 Cron 计划',
};
const dailyEvidence = { admin_recorded: '管理员已记录能力声明', not_observed: '尚无能力记录' };
const referenceEvidence = { reference_only: '仅发布者资料，未验证执行', not_observed: '暂无该版本参考资料' };
const execution = { not_implemented: '未接入' };
function record(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}
function label(mapping: Record<string,string>, value: unknown): string {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(mapping, value)
    ? mapping[value] : '未知状态';
}
type Rows = ReadonlyArray<readonly [string, string]>;
type Report = {kind:'ok'; rows:Rows} | {kind:'error'; message:string};
function report(data: Record<string, unknown>, account: Identity): Report {
  if (data.mode !== 'read_only_provider_activity_reference' || data.account_id !== account.account_id ||
      data.account_active !== account.account_active || data.plugin_id !== account.plugin_id ||
      data.plugin_version !== account.plugin_version || data.archive_sha256 !== account.package_digest ||
      data.customer_checkin_separate !== true) {
    return {kind:'error', message:'状态与当前账号或原包不匹配，请刷新账号。'};
  }
  const actions = record(data.actions);
  if (!actions) return {kind:'error', message:'服务器未提供此账号的操作状态。'};
  const daily = record(actions.daily), activity = record(actions.independent_activity), claim = record(actions.reward_claim);
  return {kind:'ok', rows:[
    ['日签预检', label(preview, daily?.manual_preview)],
    ['日签依据', label(dailyEvidence, daily?.capability_evidence)],
    ['已保存的日签排程', label(schedule, daily?.schedule_configuration)],
    ['独立活动执行', label(execution, activity?.execution)],
    ['独立活动依据', label(referenceEvidence, activity?.reference_evidence)],
    ['手动领取奖励', label(execution, claim?.manual)],
    ['定时领取奖励', label(execution, claim?.schedule)],
  ]};
}

export default function CheckinActionStatus({account, read}: {account: Identity; read: Read}) {
  const {t} = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const [answer, setAnswer] = useState<{account: Identity; version: number; report: Report} | null>(null);
  useEffect(() => {
    if (!open) return;
    const c = new AbortController();
    const finish = (value: Report) => {
      if (!c.signal.aborted) setAnswer({account,version,report:value});
    };
    read(c.signal, '/api/plugins/checkins/accounts/' + encodeURIComponent(account.account_id) + '/activity-capability')
      .then(data => finish(report(data, account))).catch(error => {
        const status = record(error)?.status;
        finish({kind:'error', message:status === 401 || status === 403 ? '没有权限查看此账号的操作状态。' :
          status === 404 ? '服务器未提供此账号的操作状态。' : '无法读取账号操作状态。'});
      });
    return () => c.abort();
  }, [account, read, open, version]);
  const current = answer?.account === account && answer.version === version ? answer.report : null;
  const title = t('账号操作状态（只读）');
  return <div className="my-3">
    <Button variant="outline" size="sm" aria-expanded={open} aria-controls={id} onClick={() => {
      setAnswer(null); setOpen(v => !v);
    }}>{title}</Button>
    {open && <section id={id} aria-label={title} className="mt-2 space-y-2">
      <p>{t('仅显示本地预检和已保存的配置，不会签到、领取或联系上游。')}</p>
      {!current ? <p role="status">{t('加载中')}</p> : <>
        {current.kind === 'error' ? <p role="alert">{t(current.message)}</p> :
          <dl className="grid gap-2 sm:grid-cols-2">{current.rows.map(([key,val]) =>
            <div key={key} className="min-w-0 border-b py-2" style={{borderColor:'var(--border-color)'}}>
              <dt className="text-xs">{t(key)}</dt><dd className="break-words">{t(val)}</dd>
            </div>)}</dl>}
        <Button size="xs" variant="ghost" onClick={() => setVersion(v => v+1)}>{t('重新读取')}</Button>
      </>}
    </section>}
  </div>;
}

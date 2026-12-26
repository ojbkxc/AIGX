import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { accountRpmPolicy, failureStatus } from './api';
import { UUID, type Account } from './types';

type Policy=Awaited<ReturnType<typeof accountRpmPolicy>>;
type Props={account:Account;disabled:boolean;onSaving:(busy:boolean)=>void};
export default function AccountRpmPolicy(props:Props) {
  const a=props.account;
  // A draft, confirmation, or late read for another account must not be reused,
  // even when both targets happen to carry the same numeric revision.
  return <ScopedPolicy key={JSON.stringify([a.tenant_id,a.id,a.generation,a.revision,a.pre_enroll_account_id])} {...props}/>;
}
function ScopedPolicy({account,disabled,onSaving}:Props) {
  const {t}=useTranslation();
  const [policy,setPolicy]=useState<Policy|null>(null);
  const [text,setText]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const [confirm,setConfirm]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>{request.current?.abort();onSaving(false);},[onSaving]);
  if(!UUID.test(account.id) || !account.pre_enroll_account_id)return null;
  const value=/^(0|[1-9]\d{0,2})$/.test(text)?Number(text):NaN;
  const changed=account.status!=='revoked' && !!policy && value!==policy.max_rpm && Number.isInteger(value) && value<=600 &&
    (value===0 || policy.storage_supports_enable);
  async function transact(write:boolean) {
    if(request.current || disabled || (write && (!confirm || !policy || !changed)))return;
    const ctl=new AbortController();request.current=ctl;setBusy(true);setConfirm(false);setNotice('');
    if(write)onSaving(true);
    try {
      const result=await accountRpmPolicy(ctl.signal,account.id,write && policy ? {
        expected_account_revision:account.revision,expected_policy_revision:policy.policy_revision,max_rpm:value,
      } : undefined);
      if(ctl.signal.aborted)return;
      setPolicy(result);setText(String(result.max_rpm));
      if(write)setNotice('服务端已确认 RPM 策略。');
    }catch(error){
      if(ctl.signal.aborted)return;
      setPolicy(null);setText('');
      const code=failureStatus(error);
      setNotice(error instanceof Error && error.message==='Invalid RPM policy receipt' ? '无法核实此账号的 RPM 策略回执。请重新读取，不会自动重试。' : code===404||code===405?'当前部署不支持此 RPM 策略。':(code===409 || code===422)?'账号未关联或策略已变化。请刷新账号并重新核对。':
        write?'提交未确认。请重新读取，不会自动重试。':'无法读取 RPM 策略。');
    }finally{
      if(!ctl.signal.aborted){setBusy(false);if(write)onSaving(false);}
      request.current=null;
    }
  }
  return <section className="pa-settings" aria-label={t('原生账号 RPM 策略')}>
    <h3>{t('原生账号 RPM 策略')}</h3>
    <Button size="sm" variant="ghost" disabled={busy||disabled} onClick={()=>void transact(false)}>{t('读取 RPM 策略')}</Button>
    {policy && <>
      <p>{t('统计原生插件对话的出站尝试，每次重试单独计数；超限直接拒绝，不排队。这不是当前连接数。')}</p>
      <p>{t('开启后，此账号的外部 HTTP 执行器会被阻止。0 表示关闭，1–600 表示每分钟尝试上限。')}</p>
      {policy.max_rpm > 0 && (policy.observation ? <dl className="pa-row-detail">
        <div><dt>{t('最近 60 秒已计入策略的尝试')}</dt><dd>{policy.observation.counted} / {policy.max_rpm}</dd></div>
        <div><dt>{t('读取时间')}</dt><dd><time dateTime={new Date(policy.observation.checkedAt).toISOString()}>
          {new Date(policy.observation.checkedAt).toLocaleString()}</time></dd></div>
        {policy.observation.counted >= policy.max_rpm && <div><dt>{t('状态')}</dt><dd>{t('读取时已达本地上限')}</dd></div>}
      </dl> : <p className="pa-muted">{t('没有可验证的尝试次数读数。')}</p>)}
      {!policy.storage_supports_enable && <p role="status">{t('当前存储不支持开启此限制；已开启的策略可设为 0 关闭。')}</p>}
      <label>{t('每分钟出站尝试上限')} <input className="pa-input" type="number" min={0} max={policy.storage_supports_enable?600:0} step={1}
        disabled={busy||disabled||account.status==='revoked'||(!policy.storage_supports_enable&&policy.max_rpm===0)}
        value={text} onChange={e=>{setText(e.target.value);setConfirm(false);setNotice('');}} /></label>
      <Button size="sm" variant="outline" disabled={!changed||busy||disabled||confirm} onClick={()=>setConfirm(true)}>{t('预览 RPM 变更')}</Button>
      {confirm && changed && <div role="group" aria-label={t('确认 RPM 变更')}>
        <p><code>{account.id}</code> · {policy.max_rpm} → {value} RPM</p>
        <p>{value===0?t('关闭限制后，不再按此账号的 RPM 策略拒绝出站尝试。'):t('开启后的新出站尝试会受限，外部执行器不再允许处理此账号。')}</p>
        <Button size="sm" disabled={busy||disabled} onClick={()=>void transact(true)}>{t('确认 RPM 变更')}</Button>
        <Button size="sm" variant="ghost" onClick={()=>setConfirm(false)}>{t('取消')}</Button>
      </div>}
    </>}
    {notice && <p role="status">{t(notice)}</p>}
  </section>;
}

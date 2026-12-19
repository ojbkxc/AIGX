import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { canConfirm, custody, type CustodyResult, type Review, type Target } from '../../api/officialTaskCustody';
import { Button } from '../ui';
import { PrivateInstallEligibility } from './OfficialTaskPrivateInstall';
import './OfficialTaskCustody.css';

// Keep feature strings scoped; UI is also usable while the older backend has no review endpoint.
const labels={
  fullPermissions:['查看完整权限清单','View full permission list'],
  noDomains:['无外联域名','No external domains'],
  title:['官方任务原包保管','Official task package custody'],
  hint:['验签和暂存会下载你选定的原包。复核与批准只读取本地暂存；这些操作都不会安装、启用、执行或创建排程。','Verify and stage download this exact release. Review and approval use the local copy only. None installs, enables, executes or schedules the task.'],
  verify:['下载并验签','Download and verify'],stage:['暂存已验签原包','Stage verified package'],review:['复核暂存权限','Review staged permissions'],approve:['仅批准原包保管','Approve custody only'],
  verified:['原包验签通过，尚未由此操作暂存。','Package verified. This action did not stage it.'],staged:['已暂存。请单独复核此版本的权限。','Staged. Review this version’s permissions separately.'],
  reviewed:['权限已读取，尚未批准保管。','Permissions loaded. Custody is not yet approved.'],approved:['保管已批准；此回执不授权安装或运行。','Custody approved. This receipt does not authorize installation or execution.'],
  ack:['我已核对此版本的权限，只批准保管。','I reviewed this version’s permissions and approve custody only.'],
  unknown:['存在未识别的权限字段，不能在此批准。','Some permissions are not understood. Approval is unavailable here.'],
  evidence:['查看来源、签名与摘要','Source, signature and digests'],permissions:['此版本请求的权限','Permissions requested by this version'],
  domains:['网络域名','Network domains'],origins:['来源','Origins'],requires:['所需能力','Required capabilities'],helpers:['辅助能力','Helpers'],
  notify:['通知','Notifications'],captcha:['验证码能力','CAPTCHA capability'],additional_fields:['额外字段','Additional fields'],
  roots:['根目录类别计数','Root category counts'],memory_mib:['内存（MiB）','Memory (MiB)'],concurrency:['并发上限','Concurrency limit'],
  uninspected_permission_fields:['未检查字段数','Uninspected fields'],yes:['请求','Requested'],no:['未请求','Not requested'],none:['无','None'],
  conflict:['来源、权限或审批版本已变。请刷新目录并重新复核，不会自动重试。','The source, permissions or review revision changed. Refresh the directory and review again. Nothing was retried.'],
  missing:['未找到此版本的保管记录或服务端不支持此操作。','No custody record was found for this version, or the server does not support this operation.'],
  full:['暂存容量已满。已有原包和记录不会被覆盖。','Custody storage is full. Existing packages and records were not overwritten.'],
  denied:['没有管理权限，未确认操作结果。','Administrator access is required. No result was confirmed.'],
  invalid:['无法核实结果。请重新复核，切勿据此安装或执行。','Could not verify the result. Review again; do not use this response to install or run anything.'],
  source:['来源 / 修订','Source / revision'],snapshot:['目录 / 修订','Directory / revision'],archive:['原包 SHA-256','Archive SHA-256'],module:['脚本 SHA-256','Script SHA-256'],
  signer:['签名密钥 / 指纹','Signer / fingerprint'],stageHash:['暂存证据 SHA-256','Stage evidence SHA-256'],permissionsHash:['权限 SHA-256','Permissions SHA-256'],
} as const;
type Label=keyof typeof labels;
type Action=Parameters<typeof custody>[0];
const pKeys=['domains','origins','requires','helpers','notify','captcha','memory_mib','concurrency','roots','additional_fields','uninspected_permission_fields'] as const;

export default function OfficialTaskCustody({target}:{target:Target}) {
  const {i18n}=useTranslation();
  const text=(k:Label)=>labels[k][i18n?.language?.startsWith('en')?1:0];
  const [result,setResult]=useState<CustodyResult|null>(null), [checked,setChecked]=useState(false);
  const [busy,setBusy]=useState<Action|null>(null),[error,setError]=useState<Label|null>(null);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>{ request.current?.abort(); request.current=null; },[]);
  const review=result?.kind==='reviewed' || result?.kind==='approved' ? result.review:null;
  const proof=review || (result?.kind==='staged'?result.stage : result?.kind==='verified'?result.proof:null);
  const stage=review || (result?.kind==='staged'?result.stage:null);
  const state=review?.revision===1?'approved':result?.kind;
  async function act(action:Action) {
    if(request.current || (action==='approve' && (!review || !canConfirm(review) || !checked)) ||
      (action==='stage' && result?.kind!=='verified')) return;
    const active=new AbortController(); request.current=active; setBusy(action);setChecked(false);setError(null);setResult(null);
    try {
      const next=await custody(action,target,active.signal,review??undefined);
      if(!active.signal.aborted) setResult(next);
    } catch(failure) {
      if(!active.signal.aborted) {
        const status=(failure as {status?:number}|null)?.status;
        setError(status===409?'conflict':status===404?'missing':status===507?'full':status===403?'denied':'invalid');
      }
    } finally {
      if(request.current===active){request.current=null;setBusy(null);}
    }
  }
  function permissionValue(key:typeof pKeys[number],p:Review['permissions']):string {
    const v=p[key];
    if(v===undefined) return '—';
    if(Array.isArray(v)) return v.length?v.join(', '):text('none');
    if(typeof v==='object') return Object.entries(v).map(([k,n])=>k+': '+n).join(', ') || text('none');
    if(typeof v==='boolean')return text(v?'yes':'no');
    return String(v);
  }
  return <section aria-label={text('title')} className="official-task-custody" aria-busy={busy!==null}>
    <strong>{text('title')}</strong> <code>{target.candidate.version}</code><p className="form-hint">{text('hint')}</p>
    <div className="plugin-center-actions">
      <Button size="sm" variant="outline" disabled={!!busy} loading={busy==='verify'} onClick={()=>void act('verify')}>{text('verify')}</Button>
      {result?.kind==='verified' && <Button size="sm" variant="outline" disabled={!!busy} onClick={()=>void act('stage')}>{text('stage')}</Button>}
      <Button size="sm" variant="outline" disabled={!!busy} loading={busy==='review'} onClick={()=>void act('review')}>{text('review')}</Button>
    </div>
    <div aria-live="polite">{state && <p>{text(state)}</p>}</div>
    {error && <p role="alert">{text(error)}</p>}
    {proof && <details><summary>{text('evidence')}</summary><dl>
      {([[text('source'),target.source+' / '+target.candidate.expected_source_revision],
        [text('snapshot'),target.candidate.expected_catalog_sha256+' / '+target.candidate.expected_snapshot_revision],
        [text('archive'),target.candidate.archive_sha256],[text('module'),proof.module],[text('permissionsHash'),proof.permissionsHash],
        ...(stage?[[text('signer'),stage.keyId+' / '+stage.keyHash],[text('stageHash'),stage.stageHash]]:[])]
      ).map(([name,value])=><div key={name}><dt>{name}</dt><dd className="plugin-center-digest"><code>{value}</code></dd></div>)}
    </dl></details>}
    {review && <div><h6>{text('permissions')}</h6>
      <div className="official-task-permissions">
        <p><b>{text('domains')}</b> · {review.permissions.domains.length?review.permissions.domains.join(', '):text('noDomains')}</p>
        <p>{text('notify')} · {permissionValue('notify',review.permissions)} · {text('captcha')} · {permissionValue('captcha',review.permissions)}</p>
        {(['requires','helpers','origins','memory_mib','concurrency','roots','additional_fields','uninspected_permission_fields'] as const).filter(k=>{
          const v=review.permissions[k];return Array.isArray(v)?v.length>0 : typeof v==='object'?Object.keys(v).length>0:!!v;
        }).map(k=><p key={k}><b>{text(k)}</b> · {permissionValue(k,review.permissions)}</p>)}
      </div>
      <details><summary>{text('fullPermissions')}</summary><dl>{pKeys.map(key=><div key={key}><dt>{text(key)}</dt>
      <dd className="plugin-center-digest">{permissionValue(key,review.permissions)}</dd></div>)}</dl></details>
      {canConfirm(review)? <><label className="plugin-center-check"><input type="checkbox" checked={checked} disabled={!!busy}
        onChange={e=>setChecked(e.currentTarget.checked)}/> {text('ack')}</label>
        <div className="plugin-center-actions"><Button size="sm" disabled={!checked || !!busy}
          onClick={()=>void act('approve')}>{text('approve')}</Button></div></> : review.revision===0 && <p role="status">{text('unknown')}</p>}
    </div>}
    {review?.revision===1 && <PrivateInstallEligibility target={target} approved={review}/>}
  </section>;
}

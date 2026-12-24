import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccountRpmPolicy from './AccountRpmPolicy';
import AccountUsageDetail from './AccountUsageDetail';
import AccountUsageSchedule from './AccountUsageSchedule';
import type { Account } from './types';

const panes = ['基本设置', '模型目录', '转发行为', '查询设置', '限流', '网络'] as const;

/** Keep discovery/form drafts mounted, but create no per-account API target before the server receipt. */
export default function AddAccountConfigPanes({ account, disabled, onSaving, children, models }: {
  account: Account | null; disabled: boolean; onSaving: (busy: boolean) => void;
  children: ReactNode; models: ReactNode;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const [modelsOpened, setModelsOpened] = useState(false);
  const [saving, setSaving] = useState(false);
  const markSaving = useCallback((busy: boolean) => { setSaving(busy); onSaving(busy); }, [onSaving]);
  const ref = useRef<Array<HTMLButtonElement | null>>([]);
  const prefix = useId();
  const blocked = disabled || saving;
  const change = (index: number) => {
    if (blocked) return;
    if (index === 1) setModelsOpened(true);
    setActive(index);
  };
  const route = account?.pre_enroll_account_id;
  const before = <p className="pa-muted">{t('创建账号后，此处才可读取和配置该账号的策略。')}</p>;
  return <div className="pa-add-config">
    <div className="pa-login-actions" role="tablist" aria-label={t('账号配置')}>
      {panes.map((label, i) => <button key={label} type="button" role="tab" ref={el => { ref.current[i] = el; }}
        aria-selected={active === i} aria-controls={prefix+'-panel-'+i} id={prefix+'-tab-'+i}
        tabIndex={i === active ? 0 : -1} disabled={blocked}
        className={'btn btn-sm '+(active === i ? 'btn-primary' : 'btn-ghost')}
        onClick={() => change(i)} onKeyDown={event => {
          const next = event.key === 'ArrowLeft' ? (i+panes.length-1)%panes.length :
            event.key === 'ArrowRight' ? (i+1)%panes.length : event.key === 'Home' ? 0 :
              event.key === 'End' ? panes.length-1 : null;
          if (next === null || blocked) return;
          event.preventDefault(); change(next); ref.current[next]?.focus();
        }}>{t(label)}</button>)}
    </div>
    {panes.map((label, i) => <section key={label} role="tabpanel" aria-labelledby={prefix+'-tab-'+i}
      id={prefix+'-panel-'+i} hidden={active !== i}>
      {i === 0 && children}
      {i === 1 && modelsOpened && models}
      {active === i && i === 2 && <>
        {route && account ? <a className="pa-link" target="_blank" rel="noopener noreferrer"
          href={'/routing?'+new URLSearchParams({tab:'plugins',account:route})}>{t('前往插件路由配置本渠道的账号顺序')}</a> :
          <p>{t('此账号未关联模型目录，不能用于渠道派发顺序。')}</p>}
        <p className="pa-muted">{t('账号列表顺序不会自动改变真实请求的路由。')}</p>
      </>}
      {active === i && i === 3 && (account ? <>
        <AccountUsageDetail account={account} disabled={blocked || account.status!=='active' || !account.credential.present}/>
        <AccountUsageSchedule account={account} disabled={blocked} onSaving={markSaving}/>
      </> : before)}
      {active === i && i === 4 && (account && route ?
        <AccountRpmPolicy account={account} disabled={blocked} onSaving={markSaving}/> :
        account ? <p>{t('请先关联模型目录，再配置原生账号 RPM 策略。')}</p> : before)}
      {active === i && i === 5 && <>
        <a className="pa-link" href="/routing?tab=proxy" target="_blank" rel="noopener noreferrer">{t('管理网络代理池')}</a>
        <p className="pa-muted">{t('此入口不会更改当前账号的代理绑定。')}</p>
      </>}
    </section>)}
  </div>;
}

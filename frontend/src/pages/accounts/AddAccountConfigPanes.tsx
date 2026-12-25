import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AccountRpmPolicy from './AccountRpmPolicy';
import AccountUsageDetail from './AccountUsageDetail';
import AccountUsageSchedule from './AccountUsageSchedule';
import { ProxyForm } from './shared/ProxyForm';
import { LimiterSection } from './shared/LimiterSection';
import { dirtyPaneFlags, USER_AGENT_PRESETS, type PreCreateSettingsDraft } from './addwizard/preCreateSettings';
import type { Account } from './types';

const panes = ['基本设置', '模型目录', '转发行为', '查询设置', '限流', '网络'] as const;

/** Keep discovery/form drafts mounted, but create no per-account API target before the server receipt. */
export default function AddAccountConfigPanes({
  account,
  disabled,
  onSaving,
  children,
  models,
  preCreateDraft,
  onChangePreCreateDraft,
}: {
  account: Account | null;
  disabled: boolean;
  onSaving: (busy: boolean) => void;
  children: ReactNode;
  models: ReactNode;
  preCreateDraft?: PreCreateSettingsDraft;
  onChangePreCreateDraft?: (next: PreCreateSettingsDraft) => void;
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
  const editable = !!preCreateDraft && !!onChangePreCreateDraft && !account;
  const dirty = editable && preCreateDraft ? dirtyPaneFlags(preCreateDraft) : [false, false, false, false, false, false];
  const patch = (part: Partial<PreCreateSettingsDraft>) => {
    if (preCreateDraft && onChangePreCreateDraft) onChangePreCreateDraft({ ...preCreateDraft, ...part });
  };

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
        }}>
        {t(label)}
        {dirty[i] && <span className="pa-dirty-dot" aria-label={t('已修改')}> *</span>}
      </button>)}
    </div>
    {panes.map((label, i) => <section key={label} role="tabpanel" aria-labelledby={prefix+'-tab-'+i}
      id={prefix+'-panel-'+i} hidden={active !== i}>
      {i === 0 && children}
      {i === 1 && modelsOpened && models}
      {active === i && i === 2 && (editable && preCreateDraft ? (
        <div className="pa-field-group">
          <label className="pa-checkbox-row">
            <input type="checkbox" checked={preCreateDraft.enabled} disabled={blocked}
              onChange={e => patch({ enabled: e.currentTarget.checked })} />
            <span>{t('创建后启用此账号')}</span>
          </label>
          <label className="pa-checkbox-row">
            <input type="checkbox" checked={preCreateDraft.allowRouteSkip} disabled={blocked}
              onChange={e => patch({ allowRouteSkip: e.currentTarget.checked })} />
            <span>{t('失败时允许自动换号')}</span>
          </label>
          <label className="pa-field">
            <span>{t('优先级')}</span>
            <input className="pa-input" type="number" value={preCreateDraft.priority} disabled={blocked}
              onChange={e => patch({ priority: e.currentTarget.value })} />
          </label>
          <label className="pa-field">
            <span>{t('并发上限')}</span>
            <input className="pa-input" type="number" min={1} max={999} value={preCreateDraft.maxConcurrent} disabled={blocked}
              onChange={e => patch({ maxConcurrent: e.currentTarget.value })} />
          </label>
          <label className="pa-field">
            <span>{t('每分钟请求上限 (RPM)')}</span>
            <input className="pa-input" type="number" min={0} max={600} value={preCreateDraft.maxRpm} disabled={blocked}
              onChange={e => patch({ maxRpm: e.currentTarget.value })} />
          </label>
          <label className="pa-field">
            <span>{t('超速等待秒数')}</span>
            <input className="pa-input" type="number" min={0} max={120} value={preCreateDraft.rpmWaitSeconds} disabled={blocked}
              onChange={e => patch({ rpmWaitSeconds: e.currentTarget.value })} />
          </label>
          <label className="pa-field">
            <span>{t('User-Agent 预设')}</span>
            <select className="pa-input" value={USER_AGENT_PRESETS.some(p => p.value === preCreateDraft.userAgent) ? preCreateDraft.userAgent : ''} disabled={blocked}
              onChange={e => patch({ userAgent: e.currentTarget.value })}>
              {USER_AGENT_PRESETS.map(p => <option key={p.label} value={p.value}>{t(p.label)}</option>)}
            </select>
          </label>
          <label className="pa-field">
            <span>{t('自定义 User-Agent')}</span>
            <input className="pa-input" type="text" value={preCreateDraft.userAgent} disabled={blocked}
              placeholder="Mozilla/5.0 …" onChange={e => patch({ userAgent: e.currentTarget.value })} />
          </label>
        </div>
      ) : <>
        {route && account ? <a className="pa-link" target="_blank" rel="noopener noreferrer"
          href={'/routing?'+new URLSearchParams({tab:'plugins',account:route})}>{t('前往插件路由配置本渠道的账号顺序')}</a> :
          <p>{t('此账号未关联模型目录，不能用于渠道派发顺序。')}</p>}
        <p className="pa-muted">{t('账号列表顺序不会自动改变真实请求的路由。')}</p>
      </>)}
      {active === i && i === 3 && (account ? <>
        <AccountUsageDetail account={account} disabled={blocked || account.status!=='active' || !account.credential.present}/>
        <AccountUsageSchedule account={account} disabled={blocked} onSaving={markSaving}/>
      </> : editable && preCreateDraft ? (
        <div className="pa-field-group">
          <label className="pa-checkbox-row">
            <input
              type="checkbox"
              checked={(preCreateDraft.usageQuery?.interval_seconds ?? 0) > 0}
              disabled={blocked}
              onChange={e => patch({
                usageQuery: e.currentTarget.checked
                  ? { ...(preCreateDraft.usageQuery ?? {}), interval_seconds: preCreateDraft.usageQuery?.interval_seconds || 3600 }
                  : null,
              })}
            />
            <span>{t('创建后开启定时用量/余额查询')}</span>
          </label>
          {(preCreateDraft.usageQuery?.interval_seconds ?? 0) > 0 && (
            <label className="pa-field">
              <span>{t('查询间隔（秒）')}</span>
              <input
                className="pa-input"
                type="number"
                min={60}
                value={preCreateDraft.usageQuery?.interval_seconds ?? 3600}
                disabled={blocked}
                onChange={e => patch({
                  usageQuery: {
                    ...(preCreateDraft.usageQuery ?? {}),
                    interval_seconds: Math.max(60, Number(e.currentTarget.value) || 3600),
                  },
                })}
              />
            </label>
          )}
        </div>
      ) : before)}
      {active === i && i === 4 && (account && route ?
        <AccountRpmPolicy account={account} disabled={blocked} onSaving={markSaving}/> :
        account ? <p>{t('请先关联模型目录，再配置原生账号 RPM 策略。')}</p> : editable && preCreateDraft ? (
          <LimiterSection
            rules={preCreateDraft.limiters}
            disabled={blocked}
            onChange={rules => patch({ limiters: rules })}
          />
        ) : before)}
      {active === i && i === 5 && (editable && preCreateDraft ? (
        <ProxyForm
          value={preCreateDraft.proxy ?? { mode: 'direct' }}
          disabled={blocked}
          onChange={proxy => patch({ proxy })}
        />
      ) : <>
        <a className="pa-link" href="/routing?tab=proxy" target="_blank" rel="noopener noreferrer">{t('管理网络代理池')}</a>
        <p className="pa-muted">{t('此入口不会更改当前账号的代理绑定。')}</p>
      </>)}
    </section>)}
  </div>;
}

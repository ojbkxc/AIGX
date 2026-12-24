import AccountUsageSchedule from './AccountUsageSchedule';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { credentialView, displayName, formatDateTime, sourceLabel } from './mappers';
import type { Account } from './types';
import AccountRpmPolicy from './AccountRpmPolicy';
import AccountUsageDetail from './AccountUsageDetail';
import BuiltinAccountModelsPane from './BuiltinAccountModelsPane';
import AccountLimiterPane, { AccountExportPane, AccountProxyPane, AccountUsageWindowPane } from './AccountSettingsPanes';
import { getAccountDetailReadings } from './api';
import Switch from '../../components/ui/Switch';
import './accounts.css';

/**
 * 账号「设置」弹窗（对应 A2A accounts-settings-dialog）：改备注名、启停、
 * 撤销、创建模型目录与完整身份信息。只暴露 AIGX 后端真实支持的动作。
 *
 * 标签页对照 A2A 的 代理 / 限流 / 用量窗口 / 导出 四组：AIGX 没有对应后端能力的页
 * 一律只读说明（AccountSettingsPanes），不摆点了没反应的表单。
 */
export default function AccountSettingsDialog({ account, pending, groups = [], onClose, onSaveSettings, onLogin, onRenew, onRevoke, onDelete, onLinkCatalog, onExport, onReveal }: {
  account: Account | null;
  pending: boolean;
  /** 已有自定义分组（供输入建议，不强制选择）。 */
  groups?: string[];
  onClose: () => void;
  onSaveSettings: (account: Account, label: string, group: string, enabled: boolean) => void;
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onRevoke: (account: Account) => void;
  /** 物理删除账号（不可恢复）；不传就不渲染删除入口。 */
  onDelete?: (account: Account) => void;
  onLinkCatalog: (account: Account) => void;
  /** 导出页：导出账号文件（含凭据）/ 查看凭据（均由页面弹二次确认）。 */
  onExport?: (account: Account) => void;
  onReveal?: (account: Account) => void;
}) {
  const { t, i18n } = useTranslation();
  const [label, setLabel] = useState('');
  const [group, setGroup] = useState('');
  const [enabled, setEnabled] = useState(false);
  const labels = ['概览','凭据','查询','提供商','代理','限流','用量窗口','导出'] as const;
  const [pane, setPane] = useState(0);
  const [modelsOpenedFor, setModelsOpenedFor] = useState<string | null>(null);
  const [rpmSaving, setRpmSaving] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement|null>>([]);
  const id = useId();
  const groupListId = `${id}-group-options`;
  const [discard, setDiscard] = useState(false);
  const [usageFields, setUsageFields] = useState<{ key: string; status: 'ready' | 'error'; reason?: string; fields: Record<string, unknown> | null } | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  useEffect(() => { setPane(0); setDiscard(false); setModelsOpenedFor(null); }, [account?.id]);
  useEffect(() => {
    setLabel(account?.label ?? '');
    setGroup(account?.group ?? '');
    setEnabled(account?.status === 'active');
  }, [account?.id, account?.label, account?.group, account?.status]);
  // 「用量窗口」页只读展示该账号最近一次保存的读数；只在打开这个页时读一次，不改写。
  const usageScope = account ? JSON.stringify([account.tenant_id, account.id, account.provider, account.generation, account.revision, readAttempt]) : '';
  useEffect(() => {
    if (!account || pane !== 6) return;
    setUsageFields(null);
    let live = true;
    const controller = new AbortController();
    void getAccountDetailReadings(controller.signal, account).then(readings => {
      if (live && !controller.signal.aborted) setUsageFields({ key: usageScope, status: 'ready', reason: readings.usage?.supported === false ? readings.usage.reason ?? 'unsupported' : undefined, fields: readings.usageFields });
    }).catch(() => {
      if (live && !controller.signal.aborted) setUsageFields({ key: usageScope, status: 'error', fields: null });
    });
    return () => { live = false; controller.abort(); };
    // pane 切换时才重读；账号标识变化由 usageScope 带入
  }, [pane, usageScope]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!account) return null;
  const changePane = (index: number) => {
    if (rpmSaving) return;
    if (index === 3) setModelsOpenedFor(account.id);
    setPane(index);
  };
  const view = credentialView(account.credential, Date.now());
  const locale = i18n.language || 'zh';
  const dirty = label.trim() !== (account.label ?? '') || group.trim() !== (account.group ?? '')
    || enabled !== (account.status === 'active');
  const dirtyHint = dirty
    ? <p className="pa-dirty-hint" role="status">{t('概览页有未保存修改，请先保存或放弃后再执行此操作。')}</p>
    : null;
  return (
    <Modal
      open
      onClose={() => dirty ? setDiscard(true) : onClose()}
      title={`${t('账号设置')} · ${displayName(account)}`}
      size="md"
      disabledClose={pending || rpmSaving}
      footer={
        <>
          {discard && dirty ? <>
            <span role="status">{t('未保存')}</span>
            <Button variant="ghost" onClick={() => setDiscard(false)}>{t('继续编辑')}</Button>
            <Button variant="outline" onClick={onClose}>{t('放弃修改')}</Button>
          </> : <Button variant="ghost" onClick={() => dirty ? setDiscard(true) : onClose()} disabled={pending || rpmSaving}>{t('关闭')}</Button>}
          <Button loading={pending} disabled={!dirty || pending || rpmSaving || account.status === 'revoked'} onClick={() => {
            onSaveSettings(account, label.trim(), group.trim(), enabled);
          }}>
            {t('保存账号信息')}
          </Button>
        </>
      }
    >
      <div className="pa-settings">
        <div role="tablist" aria-label={t('账号设置')} className="pa-login-actions">
          {labels.map((item,index) => <button type="button" role="tab" key={item} disabled={rpmSaving}
            id={id+'-tab-'+index} aria-controls={id+'-panel-'+index} aria-selected={pane===index}
            ref={element=>{tabRefs.current[index]=element;}} tabIndex={pane===index?0:-1}
            className={'btn btn-sm '+(pane===index?'btn-primary':'btn-ghost')} onClick={()=>changePane(index)}
            onKeyDown={e=>{
              const last=labels.length-1;
              const next=e.key==='ArrowRight'?(index+1)%labels.length:e.key==='ArrowLeft'?(index+last)%labels.length:
                e.key==='Home'?0:e.key==='End'?last:null;
              if(next===null)return; e.preventDefault(); changePane(next); tabRefs.current[next]?.focus();
            }}>{t(item)}</button>)}
        </div>
        <section role="tabpanel" id={id+'-panel-0'} aria-labelledby={id+'-tab-0'} hidden={pane!==0}>
        <dl className="pa-row-detail"><div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div></dl>
        <label className="pa-field">
          <span>{t('备注名（可选，仅用于展示，不参与路由或凭据）')}</span>
          <input
            className="pa-input"
            value={label}
            maxLength={64}
            disabled={pending || account.status === 'revoked'}
            placeholder={sourceLabel(account.source_lock)}
            onChange={event => setLabel(event.target.value)}
          />
          <small className="pa-muted">{t('留空即清除备注名。')}</small>
        </label>

        <label className="pa-field">
          <span>{t('自定义分组（可选，仅用于账号页筛选与展示）')}</span>
          <input
            className="pa-input"
            value={group}
            maxLength={64}
            list={groupListId}
            disabled={pending || account.status === 'revoked'}
            placeholder={t('例如：主力 / 备用')}
            onChange={event => setGroup(event.target.value)}
          />
          {groups.length > 0 && (
            <datalist id={groupListId}>
              {groups.map(name => <option key={name} value={name} />)}
            </datalist>
          )}
          <small className="pa-muted">{t('留空即清除分组。')}</small>
        </label>

        <div className="pa-field">
          <span>{t('启用账号')}</span>
          <Switch checked={enabled}
            disabled={pending || !(account.status === 'active' || account.status === 'disabled')}
            ariaLabel={`${enabled ? t('停用') : t('启用')} ${displayName(account)}`}
            title={account.status === 'active' || account.status === 'disabled'
              ? t('关闭后不参与转发，余额查询不受影响。')
              : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
            onChange={setEnabled} />
          {!(account.status === 'active' || account.status === 'disabled') && (
            <small className="pa-muted">{t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}</small>
          )}
        </div>

        </section>
        <section role="tabpanel" id={id+'-panel-1'} aria-labelledby={id+'-tab-1'} hidden={pane!==1}>
          {dirtyHint}
          <dl className="pa-row-detail">
          <div><dt>{t('凭据')}</dt><dd>{view.kind === 'absent'
            ? t('尚未保存')
            : `${t('服务端保管 · 版本 {{version}}', { version: view.version })} · ${formatDateTime(view.updatedAtMs, locale)}`}</dd></div>
          </dl>
          <div className="pa-login-actions">
            {account.status !== 'revoked' && account.login_session?.phase !== 'pending' && <Button size="sm" variant="outline" disabled={pending || dirty} onClick={()=>onLogin(account)}>{t('登录')}</Button>}
            {account.status === 'active' && account.login_session?.phase !== 'pending' && <Button size="sm" variant="outline" disabled={pending || dirty} onClick={()=>onRenew(account)}>{t('续期')}</Button>}
          {account.status !== 'revoked' && (
            <Button size="sm" variant="danger" disabled={pending || dirty} onClick={() => onRevoke(account)}>
              {t('撤销上游账号')}
            </Button>
          )}
          {onDelete && (
            <Button size="sm" variant="danger" disabled={pending || dirty}
              title={t('物理删除账号记录：销毁服务端凭据、取消进行中的登录会话，不可恢复')}
              onClick={() => onDelete(account)}>
              {t('删除账号')}
            </Button>
          )}
        </div>
        </section>
        <section role="tabpanel" id={id+'-panel-2'} aria-labelledby={id+'-tab-2'} hidden={pane!==2}>
        {dirtyHint}
        {pane===2 && <AccountUsageSchedule key={JSON.stringify([account.id,account.revision,account.generation,account.tenant_id])} account={account} disabled={pending || dirty} onSaving={setRpmSaving} />}
        {pane===2 && <AccountUsageDetail key={JSON.stringify([account.id,account.provider,account.generation,account.revision])} account={account} disabled={pending || dirty} />}
        </section>
        <section role="tabpanel" id={id+'-panel-3'} aria-labelledby={id+'-tab-3'} hidden={pane!==3}>
        <dl className="pa-row-detail">
          <div><dt>{t('来源')}</dt><dd>{sourceLabel(account.source_lock)}</dd></div>
          <div><dt>{t('渠道 · 提供商')}</dt><dd>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</dd></div>
          <div><dt>{t('租户')}</dt><dd>{account.tenant_id}</dd></div>
          <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
          <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
          <div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div>
          <div><dt>{t('模型目录')}</dt><dd>{account.pre_enroll_account_id ? t('已关联') : t('未关联')}</dd></div>
        </dl>

        <p><Link className="pa-link" to="/routing?tab=proxy">{t('管理网络代理池')}</Link> · {t('当前插件运行时无法验证此账号是否经过指定代理。此处不绑定账号。')}</p>
        <p>{account.pre_enroll_account_id
          ? <Link className="pa-link" to={`/routing?${new URLSearchParams({tab:'plugins',account:account.pre_enroll_account_id})}`}>{t('前往插件路由配置本渠道的账号顺序')}</Link>
          : t('此账号未关联模型目录，不能用于渠道派发顺序。')}</p>
        {dirtyHint}
        {modelsOpenedFor === account.id && account.pre_enroll_account_id && <BuiltinAccountModelsPane
          account={account} disabled={pending || dirty || rpmSaving} onSaving={setRpmSaving} />}

        <div className="pa-login-actions">
          {!account.pre_enroll_account_id && account.status !== 'revoked' && account.login_session?.phase !== 'pending' && (
            <Button size="sm" variant="outline" disabled={pending || dirty} onClick={() => onLinkCatalog(account)}>
              {t('创建并关联模型目录')}
            </Button>
          )}
        </div>
        </section>
        <section role="tabpanel" id={id+'-panel-4'} aria-labelledby={id+'-tab-4'} hidden={pane!==4}>
          <AccountProxyPane account={account} />
        </section>
        <section role="tabpanel" id={id+'-panel-5'} aria-labelledby={id+'-tab-5'} hidden={pane!==5}>
          {dirtyHint}
          <AccountLimiterPane />
        {pane===5 && <AccountRpmPolicy key={JSON.stringify([account.id,account.revision,account.generation,account.tenant_id])}
          account={account} disabled={pending || dirty} onSaving={setRpmSaving} />}
        </section>
        <section role="tabpanel" id={id+'-panel-6'} aria-labelledby={id+'-tab-6'} hidden={pane!==6}>
          <AccountUsageWindowPane account={account}
            reason={usageFields?.key === usageScope ? usageFields.reason : undefined}
            readStatus={usageFields?.key === usageScope ? usageFields.status : 'loading'}
            onReload={() => setReadAttempt(attempt => attempt + 1)}
            usage={usageFields?.key === usageScope ? usageFields.fields ?? undefined : undefined} />
        </section>
        <section role="tabpanel" id={id+'-panel-7'} aria-labelledby={id+'-tab-7'} hidden={pane!==7}>
          <AccountExportPane account={account} onExport={onExport} onReveal={onReveal} />
        </section>
      </div>
    </Modal>
  );
}

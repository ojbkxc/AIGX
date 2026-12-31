import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Lock, ShieldAlert } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Select from '../../components/ui/Select';
import BatchAccountSettings, { type RunConfigBatch } from './BatchAccountSettings';
import type { ConfigVerb } from './settings/batch';
import BatchRpmPolicy from './BatchRpmPolicy';
import { matchesAccount } from './mappers';
import { batchAccountName, batchAccountProfile, matchesMaskedAccount, readBatchAccountMask } from './batchAccountIdentity';
import { canRenew } from './renewSelected';
import type { Account, AccountStatus } from './types';

export type BatchVerb = 'enable' | 'disable' | 'revoke' | 'renew' | 'refresh' | 'remove' | 'metadata';

const VERBS: Array<{ value: BatchVerb; label: string; verb: string; danger?: boolean; note: string; available: boolean; reason?: string }> = [
  { value: 'enable', label: '批量启用', verb: '启用', note: '启用全部 {{count}} 个账号并恢复参与转发。', available: true },
  { value: 'disable', label: '批量停用', verb: '停用', note: '停用全部 {{count}} 个账号，保留凭证与配置。', available: true },
  { value: 'renew', label: '逐个续期', verb: '续期', note: '逐个续期 {{count}} 个账号的授权凭证；每步以最新修订号提交，遇到未确认结果即停止。', available: true },
  { value: 'refresh', label: '刷新 Token', verb: '刷新', note: '逐个刷新 {{count}} 个账号的 Token（未到期也会尝试），不改其他配置。', available: true },
  { value: 'revoke', label: '批量撤销', verb: '撤销', danger: true, note: '永久撤销 {{count}} 个账号并销毁服务端凭据，执行前会再次确认。', available: true },
  { value: 'metadata', label: '导出已选账号信息（不含凭据）', verb: '导出', note: '导出已选账号信息（不含凭据）', available: true },
  { value: 'remove', label: '删除', verb: '删除', danger: true, note: '永久删除 {{count}} 个账号及登录态，执行前会再次确认。', available: true },
];

const CONFIG_VERBS: { value: ConfigVerb; label: string }[] = [
  { value: 'proxy', label: '修改代理' },
  { value: 'concurrency', label: '并发上限' },
  { value: 'usageQuery', label: '查询设置' },
  { value: 'limiters', label: '限制器' },
];

const STATUS_ORDER: Array<{ key: AccountStatus; label: string; tone: 'success' | 'warning' | 'neutral' | 'danger' }> = [
  { key: 'active', label: '已授权', tone: 'success' },
  { key: 'pending_login', label: '待登录', tone: 'warning' },
  { key: 'disabled', label: '已停用', tone: 'neutral' },
  { key: 'revoked', label: '已撤销', tone: 'danger' },
];

export default function BatchActionsDialog({ accounts, selected, provider, defaultVerb = 'enable', masked: maskProp, ordinals: accountOrdinals, busy, onClose, onRun, runConfigBatch, onWarmup }: {
  accounts: Account[];
  selected: ReadonlySet<string>;
  provider?: string;
  defaultVerb?: BatchVerb;
  masked?: boolean;
  ordinals?: ReadonlyMap<string, number>;
  busy: boolean;
  onClose: () => void;
  runConfigBatch?: RunConfigBatch;
  onWarmup?: (targets: Account[]) => void;
  onRun: (verb: BatchVerb, targets: Account[]) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [verb, setVerb] = useState<BatchVerb | ConfigVerb | 'rpm'>(defaultVerb);
  const [showList, setShowList] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'' | AccountStatus>('');
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(selected));

  const [actionBusy, setActionBusy] = useState(false);
  const locked = busy || actionBusy;
  const config = CONFIG_VERBS.find(item => item.value === verb);
  const [storedMask] = useState(readBatchAccountMask);
  const masked = maskProp ?? storedMask;
  const ordinals = useMemo(() => accountOrdinals ?? new Map(accounts.map((account, i) => [account.id, i + 1])), [accounts, accountOrdinals]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return accounts.filter(account => !statusFilter || account.status === statusFilter)
      .filter(account => !q || (masked
        ? matchesMaskedAccount(account, q, ordinals.get(account.id))
        : matchesAccount(account, { query: q })));
  }, [accounts, statusFilter, query, masked, ordinals]);
  const targets = useMemo(() => shown.filter(account => chosen.has(account.id)), [shown, chosen]);
  const allPicked = shown.length > 0 && shown.every(account => chosen.has(account.id));
  const toggleAll = () => setChosen(current => {
    const next = new Set(current);
    if (allPicked) shown.forEach(account => next.delete(account.id));
    else shown.forEach(account => next.add(account.id));
    return next;
  });
  const activeMeta = VERBS.find(item => item.value === verb);
  const needsCredential = verb === 'refresh' || verb === 'renew';
  const canRun = !locked && (needsCredential ? targets.some(canRenew) : targets.length > 0);

  return (
    <Modal open onClose={() => { if (!locked) onClose(); }} title={[provider, t('批量操作 · 已选 {{count}} 个账号', { count: targets.length })].filter(Boolean).join(' · ')}
      size="lg" disabledClose={locked}
      footer={<>
        <Button variant="outline" disabled={locked} onClick={onClose}>{activeMeta ? t('取消') : t('关闭')}</Button>
        {activeMeta && <Button variant={activeMeta.danger ? 'danger' : 'primary'} disabled={!canRun}
          onClick={() => onRun(activeMeta.value, targets)}
          title={verb === 'metadata' ? t(activeMeta.label) : t('确认执行将弹出二次确认')}>
          {busy ? t('执行中…') : t('确认并执行')}
        </Button>}
      </>}>
      <div className="pa-batchdlg">
        <div className="pa-batchdlg-verbs" role="group" aria-label={t('批量动作')}>
          {VERBS.map(item => (
            <button key={item.value} type="button" className={`pa-batchdlg-chip${verb === item.value ? ' is-active' : ''}`}
              aria-pressed={verb === item.value} disabled={locked}
              onClick={() => setVerb(item.value)}>
              {t(item.label)}
            </button>
          ))}
          <button type="button" className={`pa-batchdlg-chip${verb === 'rpm' ? ' is-active' : ''}`}
            aria-pressed={verb === 'rpm'} disabled={locked} onClick={() => setVerb('rpm')}>{t('请求速率')}</button>
          {CONFIG_VERBS.map(item => (
            <button key={item.value} type="button"
              className={`pa-batchdlg-chip${!runConfigBatch ? ' is-unavailable' : verb === item.value ? ' is-active' : ''}`}
              aria-pressed={verb === item.value} disabled={locked || !runConfigBatch}
              title={runConfigBatch ? undefined : t('当前页面不可用')}
              onClick={() => setVerb(item.value)}>
              {t(item.label)}
            </button>
          ))}
          <button type="button" className={onWarmup ? 'pa-batchdlg-chip' : 'pa-batchdlg-chip is-unavailable'}
            disabled={locked || !onWarmup || !targets.length} onClick={() => onWarmup?.(targets)}
            title={!onWarmup ? t('当前页面不可用') : undefined}>{t('预热')}</button>
        </div>
        {activeMeta && <p className="pa-muted">{t(activeMeta.note, { count: targets.length })}</p>}

        {needsCredential && !targets.every(canRenew) && <p className="pa-muted">
          {t('仅可刷新已有凭据且没有待处理登录的启用账号。')}
        </p>}
        <div className="pa-batchdlg-toolbar">
          <Button size="sm" variant="ghost" aria-controls={listId} aria-expanded={showList} onClick={() => setShowList(value => !value)}>
            {showList ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            {showList ? t('收起名单') : t('展开名单')}
          </Button>
          <label className="pa-search">
            <input disabled={locked} value={query} placeholder={masked ? t('搜索账号') : t('搜索账号 / 备注 / 提供商')} aria-label={t('搜索账号')}
              onChange={event => setQuery(event.target.value)} />
          </label>
          <Select disabled={locked} className="pa-input" aria-label={t('按状态筛选')} value={statusFilter}
            onChange={event => setStatusFilter(event.target.value as '' | AccountStatus)}>
            <option value="">{t('全部状态')}</option>
            {STATUS_ORDER.map(item => <option key={item.key} value={item.key}>{t(item.label)}</option>)}
          </Select>
          <label className="pa-inline-check">
            <input type="checkbox" checked={allPicked} disabled={locked || shown.length === 0}
              ref={node => { if (node) node.indeterminate = !allPicked && targets.length > 0; }}
              onChange={toggleAll} aria-label={t('全选当前结果')} />
            {t('全选当前结果')}
          </label>
          <span className="pa-muted">{t('作用 {{count}} 个账号', { count: targets.length })}</span>
        </div>
        <div id={listId} hidden={!showList}>
          {showList && (shown.length === 0 ? <p role="status">{t('没有匹配的账号')}</p> : (
            <ul className="pa-batchdlg-list">
              {shown.map(account => {
                const name = batchAccountName(account, masked, ordinals.get(account.id));
                const profile = masked ? [] : batchAccountProfile(account, name);
                return <li key={account.id}>
                <label className="pa-inline-check">
                  <input type="checkbox" checked={chosen.has(account.id)} disabled={locked}
                    onChange={event => {
                      const checked = event.target.checked;
                      setChosen(previous => {
                        const next = new Set(previous);
                        if (checked) next.add(account.id); else next.delete(account.id);
                        return next;
                      });
                    }} />
                  <strong>{name}</strong> {profile.length > 0 && <span>{profile.join(' · ')}</span>} <span>{account.provider}</span> {!masked && <code>{account.id}</code>}
                </label>
              </li>;
              })}
            </ul>
          ))}
        </div>
        {config && runConfigBatch && <BatchAccountSettings key={config.value} verb={config.value} accounts={targets} visible={shown}
          masked={masked} ordinals={ordinals} disabled={busy} onBusy={setActionBusy} run={runConfigBatch} />}
        {verb === 'rpm' && <BatchRpmPolicy accounts={targets} masked={masked} ordinals={ordinals} disabled={busy} onBusy={setActionBusy} />}
        {activeMeta?.danger && (
          <p className="pa-batchdlg-danger" role="alert">
            <ShieldAlert size={14} aria-hidden />
            {t('此操作不可恢复，确认后会再次弹窗确认。')}
          </p>
        )}
        <p className="pa-muted"><Lock size={12} aria-hidden /> {t('仅对当前显示并可操作的账号生效；被筛选隐藏的已选账号不会参与。')}</p>
      </div>
    </Modal>
  );
}

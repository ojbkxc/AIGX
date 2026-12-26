import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Lock, ShieldAlert } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Select from '../../components/ui/Select';
import BatchRpmPolicy from './BatchRpmPolicy';
import { matchesAccount } from './mappers';
import { batchAccountName, batchAccountProfile, matchesMaskedAccount, readBatchAccountMask } from './batchAccountIdentity';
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

/** A2A 批量操作里 AIGX 后端暂未提供的动作：只列出，禁用并标原因（不假成功）。 */
const UNAVAILABLE_VERBS: Array<{ label: string; reason: string }> = [
  { label: '修改代理', reason: '账号代理配置接口尚未提供（A2A: accounts-proxy-form）' },
  { label: '并发上限', reason: '并发上限接口尚未提供（A2A: maxConcurrent PATCH）' },
  { label: '限制器', reason: '限制器规则接口尚未提供（A2A: /api/accounts/limiter-*）' },
  { label: '预热', reason: '账号预热接口尚未提供（A2A: accounts-warmup）' },
];

const STATUS_ORDER: Array<{ key: AccountStatus; label: string; tone: 'success' | 'warning' | 'neutral' | 'danger' }> = [
  { key: 'active', label: '已授权', tone: 'success' },
  { key: 'pending_login', label: '待登录', tone: 'warning' },
  { key: 'disabled', label: '已停用', tone: 'neutral' },
  { key: 'revoked', label: '已撤销', tone: 'danger' },
];

/**
 * 批量操作中枢（照 A2A accounts-batch-dialog 的形态）：先选动作、再选作用账号，
 * 不可用的动作灰掉并写明原因。真正执行时回调给页面（页面用现有 batch / 逐个续期接口）。
 *
 * 为什么单做一层而不用 A2A 的十项参数表单：AIGX 后端当前只支持 启用/停用/撤销/续期，
 * 把参数表单照搬过来只会变成一堆禁用控件；这里用「动作胶囊 + 账号列表」把可用的路径
 * 收齐，其余动作与原因一起列出（用户能看出后端缺什么）。
 */
export default function BatchActionsDialog({ accounts, selected, provider, defaultVerb = 'enable', masked: maskProp, ordinals: accountOrdinals, busy, onClose, onRun }: {
  accounts: Account[];
  selected: ReadonlySet<string>;
  provider?: string;
  defaultVerb?: BatchVerb;
  masked?: boolean;
  ordinals?: ReadonlyMap<string, number>;
  busy: boolean;
  onClose: () => void;
  onRun: (verb: BatchVerb, targets: Account[]) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [verb, setVerb] = useState<BatchVerb | 'rpm'>(defaultVerb);
  const [showList, setShowList] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'' | AccountStatus>('');
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(selected));

  const [rpmBusy, setRpmBusy] = useState(false);
  const locked = busy || rpmBusy;
  const verbsAvailable = VERBS;
  const verbsUnavailable = UNAVAILABLE_VERBS;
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
  const activeMeta = VERBS.find(item => item.value === verb) ?? VERBS[0];
  const canRun = !busy && targets.length > 0;

  return (
    <Modal open onClose={() => { if (!locked) onClose(); }} title={[provider, t('批量操作 · 已选 {{count}} 个账号', { count: targets.length })].filter(Boolean).join(' · ')}
      size="lg" disabledClose={locked}
      footer={<>
        <Button variant="outline" disabled={locked} onClick={onClose}>{verb === 'rpm' ? t('关闭') : t('取消')}</Button>
        {verb !== 'rpm' && <Button variant={activeMeta.danger ? 'danger' : 'primary'} disabled={!canRun}
          onClick={() => onRun(activeMeta.value, targets)}
          title={verb === 'metadata' ? t(activeMeta.label) : t('确认执行将弹出二次确认')}>
          {busy ? t('执行中…') : t('确认并执行')}
        </Button>}
      </>}>
      <div className="pa-batchdlg">
        <div className="pa-batchdlg-verbs" role="group" aria-label={t('批量动作')}>
          {verbsAvailable.map(item => (
            <button key={item.value} type="button" className={`pa-batchdlg-chip${verb === item.value ? ' is-active' : ''}`}
              aria-pressed={verb === item.value} disabled={locked}
              onClick={() => setVerb(item.value)}>
              {t(item.label)}
            </button>
          ))}
          <button type="button" className={`pa-batchdlg-chip${verb === 'rpm' ? ' is-active' : ''}`}
            aria-pressed={verb === 'rpm'} disabled={locked} onClick={() => setVerb('rpm')}>{t('请求速率')}</button>
          {verbsUnavailable.map(item => (
            <button key={item.label} type="button" className="pa-batchdlg-chip is-unavailable"
              disabled title={`${t('不可用')}：${t(item.reason)}`}>
              {t(item.label)}
            </button>
          ))}
        </div>
        {verb !== 'rpm' && <p className="pa-muted">{t(activeMeta.note, { count: targets.length })}</p>}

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
        {verb === 'rpm' && <BatchRpmPolicy accounts={targets} masked={masked} ordinals={ordinals} disabled={busy} onBusy={setRpmBusy} />}
        {activeMeta.danger && (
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

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { accountRpmPolicy, failureStatus } from './api';
import { batchAccountName, readBatchAccountMask } from './batchAccountIdentity';
import { UUID, type Account } from './types';

type Props = { accounts: Account[]; disabled: boolean; onBusy: (value: boolean) => void; masked?: boolean; ordinals?: ReadonlyMap<string, number> };
type Policy = Awaited<ReturnType<typeof accountRpmPolicy>>;
type Result = 'unlinked' | 'unsupported' | 'unreadable' | 'unchanged' | 'ready' | 'saved' | 'conflict' | 'unknown' | 'unsent';
type Row = { account: Account; result: Result; policy?: Policy };
const messages: Record<Result, string> = {
  unlinked: '不适用：账号未关联或已撤销', unsupported: '当前存储不支持开启此限制；已开启的策略可设为 0 关闭。',
  unreadable: '无法读取 RPM 策略。', unchanged: '无需更改', ready: '待确认',
  saved: '服务端已确认 RPM 策略。', conflict: '账号或策略已变化，未保存',
  unknown: '提交未确认。请重新读取，不会自动重试。', unsent: '未提交',
};

/** Only the visible, checked rows in a single tenant are in scope. A change of
 * identity, linkage or revision destroys the preview, even for equal limits. */
export default function BatchRpmPolicy(props: Props) {
  const key = JSON.stringify([props.disabled, props.accounts.map(a =>
    [a.id, a.tenant_id, a.provider, a.generation, a.revision, a.pre_enroll_account_id, a.status])]);
  return <ScopedBatch key={key} {...props}/>;
}

function ScopedBatch({ accounts, disabled, onBusy, masked: maskProp, ordinals }: Props) {
  const [storedMask] = useState(readBatchAccountMask);
  const masked = maskProp ?? storedMask;
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const request = useRef<AbortController | null>(null);
  const stopped = useRef(false);
  const [stopping, setStopping] = useState(false);
  useEffect(() => () => { request.current?.abort(); onBusy(false); }, [onBusy]);
  const value = /^(0|[1-9]\d{0,2})$/.test(text) ? Number(text) : NaN;
  const valid = !disabled && accounts.length > 0 && accounts.length <= 32 && Number.isInteger(value) && value <= 600 &&
    accounts.every(a => !!a.tenant_id && a.tenant_id === accounts[0].tenant_id && UUID.test(a.id) &&
      Number.isSafeInteger(a.revision) && a.revision >= 1) && new Set(accounts.map(a => a.id)).size === accounts.length;
  const changes = rows.filter(r => r.result === 'ready');
  function begin() {
    const ctl = new AbortController();
    stopped.current = false; setStopping(false);
    request.current = ctl; setRunning(true); onBusy(true);
    return ctl;
  }
  function finish(ctl: AbortController) {
    if (!ctl.signal.aborted) { request.current = null; setRunning(false); onBusy(false); }
  }
  async function preview() {
    if (!valid || request.current) return;
    const ctl = begin();
    setRows([]);
    const next: Row[] = [];
    try {
      for (const account of accounts) {
        if (ctl.signal.aborted) return;
        if (stopped.current) { next.push({ account, result: 'unsent' }); continue; }
        if (account.status === 'revoked' || !account.pre_enroll_account_id || !UUID.test(account.pre_enroll_account_id)) {
          next.push({ account, result: 'unlinked' }); continue;
        }
        try {
          const policy = await accountRpmPolicy(ctl.signal, account.id);
          const result = policy.max_rpm === value ? 'unchanged' : value > 0 && !policy.storage_supports_enable ? 'unsupported' : 'ready';
          next.push({ account, result, policy });
        } catch (error) {
          if ([401, 403, 429].includes(failureStatus(error) ?? 0)) stopped.current = true;
          next.push({ account, result: 'unreadable' });
        }
      }
      if (!ctl.signal.aborted) setRows(next);
    } finally { finish(ctl); }
  }
  async function save() {
    if (!valid || request.current || !changes.length) return;
    const ctl = begin();
    const next = rows.map(row => row.result === 'ready' ? { ...row, result: 'unsent' as const } : row);
    setRows([...next]);
    try {
      for (const row of changes) {
        if (ctl.signal.aborted || !row.policy) return;
        if (stopped.current) break;
        const i = next.findIndex(r => r.account.id === row.account.id);
        try {
          // The transport verifies the returned account, requested limit and incremented policy revision.
          await accountRpmPolicy(ctl.signal, row.account.id, {
            expected_account_revision: row.account.revision, expected_policy_revision: row.policy.policy_revision, max_rpm: value,
          });
          next[i] = { ...row, result: 'saved' };
        } catch (error) {
          next[i] = { ...row, result: failureStatus(error) === 409 ? 'conflict' : 'unknown' };
          break; // No automatic retry and no more writes to the remaining preview.
        }
        if (!ctl.signal.aborted) setRows([...next]);
      }
      if (!ctl.signal.aborted) setRows(next);
    } finally { finish(ctl); }
  }
  return <section aria-label={t('原生账号 RPM 策略')}>
    <p>{t('统计原生插件对话的出站尝试，每次重试单独计数；超限直接拒绝，不排队。这不是当前连接数。')}</p>
    <p>{t('开启后，此账号的外部 HTTP 执行器会被阻止。0 表示关闭，1–600 表示每分钟尝试上限。')}</p>
    <p>{t('逐个保存，不会回滚已保存的账号。遇到冲突或结果未确认时，停止提交后续账号。')}</p>
    <label>{t('每分钟出站尝试上限')} <input className="pa-input" type="number" min={0} max={600} step={1}
      disabled={disabled || running} value={text} onChange={e => { setRows([]); setText(e.target.value); }} /></label>
    {accounts.length > 32 && <p role="status">{t('请先将范围缩小到 32 个可读取账号以内。')}</p>}
    {accounts.length > 0 && accounts.some(a => a.tenant_id !== accounts[0].tenant_id) && <p role="status">{t('请仅选择同一租户的账号。')}</p>}
    <Button size="sm" variant="outline" disabled={!valid || running} onClick={() => void preview()}>{t('预览 RPM 变更')}</Button>
    {running && <Button size="sm" variant="ghost" disabled={stopping} onClick={() => { stopped.current = true; setStopping(true); }}>
      {t('停止后续操作（已发出的请求仍会完成）')}
    </Button>}
    {rows.length > 0 && <ul aria-live="polite">{rows.map(({ account, result, policy }, index) => <li key={account.id}>
      <strong>{batchAccountName(account, masked, ordinals?.get(account.id) ?? index + 1)}</strong> · {!masked && <><code>{account.id}</code> · </>}{policy &&
        <>{policy.max_rpm}{result !== 'unsupported' && result !== 'unchanged' && <> → {value}</>} RPM · </>}{t(messages[result])}
    </li>)}</ul>}
    {changes.length > 0 && <Button size="sm" disabled={disabled || running} onClick={() => void save()}>
      {t('确认 RPM 变更')} ({changes.length})
    </Button>}
  </section>;
}

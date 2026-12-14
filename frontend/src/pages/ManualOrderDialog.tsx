import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Modal } from '../components/ui';
import { createRequestUuid } from '../lib/request-uuid';
import type { OrderItem, User } from '../types';

type Request = Parameters<typeof api.createManualOrder>[0];
type SearchState = { query: string; users: User[]; error: boolean };

export default function ManualOrderDialog({ open, onClose, onCreated }: {
  open: boolean;
  onClose: () => void;
  onCreated: (order: OrderItem) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchState | null>(null);
  const [selected, setSelected] = useState<User | null>(null);
  const [amount, setAmount] = useState('');
  const [remark, setRemark] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [searchAttempt, setSearchAttempt] = useState(0);
  const pending = useRef<Request | null>(null);
  const busyRef = useRef(false);
  const keyword = query.trim();
  const onlyInteger = /^[1-9][0-9]{0,6}$/.test(amount.trim());
  const validAmount = onlyInteger && Number(amount) <= 1_000_000;
  const locked = busy || pending.current !== null;
  const matches = search?.query === keyword ? search : null;

  useEffect(() => {
    if (!open || !keyword || selected) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.listUsers({ page: 1, size: 10, keyword, identity_only: 'true' });
        if (!current) return;
        if (result?.success !== true) throw new Error('User search failed');
        setSearch({ query: keyword, users: result.data ?? [], error: false });
      } catch {
        if (current) setSearch({ query: keyword, users: [], error: true });
      }
    }, 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [open, keyword, selected, searchAttempt]);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyRef.current || !selected || !validAmount) return;
    const user_id = String(selected.id);
    let request = pending.current;
    if (!request) {
      try {
        request = {
          user_id, amount: Number(amount), request_id: createRequestUuid(),
          ...(remark.trim() ? { remark: remark.trim() } : {}),
        };
      } catch {
        setError(t('无法安全生成订单请求，请刷新后重试。'));
        return;
      }
    }
    pending.current = request;
    busyRef.current = true;
    setBusy(true);
    setError('');
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 30_000);
    try {
      const result = await api.createManualOrder(request, controller.signal);
      const order = result?.data;
      if (result?.success !== true || !order?.trade_no || order.user_id !== request.user_id
        || order.amount !== request.amount || order.payment_method !== 'manual') {
        throw new Error(t('未能确认创建结果，请使用同一请求重试。'));
      }
      pending.current = null;
      setAmount('');
      setRemark('');
      setQuery('');
      setSearch(null);
      setSelected(null);
      onCreated(order);
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? err.status : undefined;
      if ([400, 401, 403, 404, 409, 422].some((code) => status === code)) {
        pending.current = null;
      }
      setError(err instanceof Error && err.name !== 'AbortError' ? err.message : t('未能确认创建结果，请使用同一请求重试。'));
    } finally {
      window.clearTimeout(timer);
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title={t('手工创建充值订单')} onClose={onClose} disabledClose={busy} size="md">
      <form className="ord-dialog-form" onSubmit={(event) => void submit(event)}>
        <p className="form-hint">{t('只生成待支付订单，不扣款，也不会增加用户余额。')}</p>
        {selected ? (
          <div className="ord-dialog-selected">
            <span className="ord-account">{selected.username} · {selected.email}</span>
            <button type="button" className="btn btn-outline btn-sm" disabled={locked} onClick={() => {
              setSelected(null); setSearch(null);
            }}>{t('更换用户')}</button>
          </div>
        ) : (
          <>
            <label htmlFor="manual-order-user-search">{t('搜索用户')}</label>
            <input id="manual-order-user-search" className="form-input" type="search" value={query} onChange={(event) => {
              setQuery(event.target.value); setSearch(null);
            }} placeholder={t('输入用户名或邮箱')} />
            {keyword && (!matches ? <span role="status" className="form-hint">{t('搜索中…')}</span> : matches.error ? (
              <div role="alert">
                {t('无法搜索用户')}
                <button type="button" className="btn btn-outline btn-sm" onClick={() => {
                  setSearch(null); setSearchAttempt((n) => n + 1);
                }}>{t('重试')}</button>
              </div>
            ) : matches.users.length === 0 ? <span role="status" className="form-hint">{t('未找到用户')}</span> : (
              <ul className="ord-dialog-users" aria-label={t('匹配的用户')}>
                {matches.users.map((user) => <li key={user.id}>
                  <button type="button" className="btn btn-outline" onClick={() => setSelected(user)}>
                    {user.username} · {user.email}
                  </button>
                </li>)}
              </ul>
            ))}
          </>
        )}
        <label htmlFor="manual-order-amount">{t('订单金额（人民币元）')}</label>
        <input id="manual-order-amount" className="form-input" inputMode="numeric" required value={amount}
          disabled={locked} maxLength={7} aria-describedby="manual-order-amount-hint" onChange={(event) => setAmount(event.target.value)} />
        <span className="form-hint" id="manual-order-amount-hint">{t('请输入 1 至 1,000,000 之间的整数。')}</span>
        <label htmlFor="manual-order-remark">{t('订单备注（可选）')}</label>
        <textarea id="manual-order-remark" className="form-input" rows={2} maxLength={500} value={remark}
          disabled={locked} onChange={(event) => setRemark(event.target.value)} />
        {error && <p role="alert" className="error-message">{error}</p>}
        {pending.current && !busy && <p className="form-hint">{t('重试会使用同一订单请求，不会重复建单。')}</p>}
        <div className="ord-dialog-actions">
          <button type="button" className="btn btn-outline" disabled={busy} onClick={onClose}>{t('取消')}</button>
          <button type="submit" className="btn btn-primary" disabled={!selected || !validAmount || busy}>
            {busy ? t('创建中…') : pending.current ? t('重试建单') : t('创建待支付订单')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

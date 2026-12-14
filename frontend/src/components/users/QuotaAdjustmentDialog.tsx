import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import type { UserQuotaAdjustment, UserQuotaAdjustmentReceipt } from '../../api/endpoints/users_models';
import { Button, FormDialog, Input } from '../ui';

export interface AdjustmentUser {
  id: string | number;
  email: string;
  quota: number;
  remaining: number;
}

export type PendingAdjustment = {
  user: AdjustmentUser;
  payload: UserQuotaAdjustment;
};

export function quotaDelta(input: string): number | null {
  const value = input.trim();
  if (!/^[+-][0-9]+$/.test(value)) return null;
  const amount = Number(value);
  return amount !== 0 && Number.isSafeInteger(amount) ? amount : null;
}

function operationId(): string {
  // getRandomValues is available on non-TLS self-hosted installations too.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export default function QuotaAdjustmentDialog({ user, mode = 'adjust', initialPending, onPending, onClose, onSaved }: {
  user: AdjustmentUser;
  mode?: 'add' | 'adjust';
  initialPending?: PendingAdjustment;
  onPending: (next: PendingAdjustment | undefined) => void;
  onClose: () => void;
  onSaved: (receipt: UserQuotaAdjustmentReceipt) => void;
}) {
  const { t, i18n } = useTranslation();
  const number = (n: number) => n.toLocaleString(i18n.language);
  const signed = (n: number) => n > 0 ? `+${number(n)}` : number(n);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [review, setReview] = useState<PendingAdjustment | undefined>(initialPending);
  const [unknown, setUnknown] = useState(Boolean(initialPending));
  const [receipt, setReceipt] = useState<UserQuotaAdjustmentReceipt>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const current = review?.user ?? user;

  const afterRemaining = review && (current.remaining > 0 || review.payload.delta < 0)
    ? current.remaining + review.payload.delta : null;

  function preview(): void {
    const entered = amount.trim();
    const delta = mode === 'add' && /^[0-9]+$/.test(entered) ? quotaDelta(`+${entered}`) : quotaDelta(entered);
    if (mode === 'add' && (delta === null || delta <= 0)) {
      setError(t('请输入要增加的正整数额度。'));
      return;
    }
    if (delta === null || !Number.isSafeInteger(current.quota + delta)
        || !Number.isSafeInteger(current.remaining + delta)) {
      setError(t('请输入带正负号的非零整数调整量，例如 +100 或 -100。'));
      return;
    }
    if (delta < -current.remaining) {
      setError(t('扣减超过当前可用额度。'));
      return;
    }
    const explanation = reason.trim();
    if (delta < 0 && !explanation) {
      setError(t('扣减额度时请填写原因。'));
      return;
    }
    if (new TextEncoder().encode(explanation).length > 1024) {
      setError(t('调整原因不能超过 1024 字节。'));
      return;
    }
    setError('');
    setReview({
      user,
      payload: { delta, ...(explanation ? { reason: explanation } : {}), operation_id: operationId() },
    });
  }

  const submit = async (): Promise<void> => {
    if (!review || receipt || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError('');
    onPending(review);
    const previouslyUnknown = unknown;
    try {
      const res = await api.adjustUserQuota(review.user.id, review.payload);
      const data = res?.data;
      if (!res?.success || !data || String(data.user_id) !== String(review.user.id)
          || data.operation_id !== review.payload.operation_id || data.delta !== review.payload.delta
          || !Number.isSafeInteger(data.quota) || !Number.isSafeInteger(data.remaining)) {
        throw new Error();
      }
      onPending(undefined);
      setUnknown(false);
      setReceipt(data);
      onSaved(data);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      // After an ambiguous request, even a subsequent definite rejection cannot prove the
      // original did not apply (permissions, user existence or account state may have changed).
      if (!previouslyUnknown && (status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 409 || status === 422)) {
        onPending(undefined);
        setError(err instanceof Error ? err.message : t('额度调整被拒绝。'));
        setReview(undefined);
      } else {
        setUnknown(true);
        setError(t('暂时无法确认结果。重试会使用原操作编号，不会重复调整。'));
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <FormDialog
      open
      title={mode === 'add' ? t('加额度') : t('调整用户额度')}
      onClose={onClose}
      onSubmit={receipt ? onClose : review ? submit : preview}
      saving={sending}
      error={error || undefined}
      footer={review ? <>
        <Button variant="outline" disabled={sending} onClick={receipt || unknown ? onClose : () => { setReview(undefined); setError(''); }}>
          {receipt || unknown ? t('关闭') : t('返回修改')}
        </Button>
        {!receipt ? <Button disabled={sending} onClick={() => void submit()}>
          {sending ? t('保存中…') : unknown ? t('重试同一调整') : t('确认额度调整')}
        </Button> : null}
      </> : undefined}
      submitLabel={t('预览额度调整')}
    >
      <p className="us-quota-target">{user.email}</p>
      {receipt ? (
        <div role="status">
          <strong>{t('额度调整已记录：{{delta}}', { delta: signed(receipt.delta) })}</strong>
          <dl className="us-quota-preview">
            <dt>{t('调整后总额（额度）')}</dt><dd>{number(receipt.quota)}</dd>
            <dt>{t('调整时可用（额度）')}</dt><dd>{number(receipt.remaining)}</dd>
          </dl>
          <Link to={`/wallet-ledger/${encodeURIComponent(String(user.id))}`}>{t('查看额度流水')}</Link>
          {receipt.replayed ? <p className="form-hint">{t('已找回原调整结果，当前可用额度请以列表为准。')}</p> : null}
        </div>
      ) : review ? (
        <>
          <dl className="us-quota-preview">
            <dt>{t('调整量（额度）')}</dt><dd>{signed(review.payload.delta)}</dd>
            <dt>{t('总额：原值 → 预计值')}</dt><dd>{number(current.quota)} → {number(current.quota + review.payload.delta)}</dd>
            <dt>{t('可用：原值 → 预计值')}</dt><dd>{number(current.remaining)} → {afterRemaining === null
              ? t('以服务端结算为准') : number(afterRemaining)}</dd>
            {review.payload.reason && <><dt>{t('调整原因')}</dt><dd>{review.payload.reason}</dd></>}
          </dl>
          <p className="form-hint">{unknown
            ? t('如需稍后重试，请保留此页面，避免重新发起同一笔调整。')
            : t('预览基于当前列表快照。确认时会按服务端可用额度校验。')}</p>
        </>
      ) : (
        <>
          <dl className="us-quota-preview">
            <dt>{t('当前可用（额度）')}</dt><dd>{number(user.remaining)}</dd>
          </dl>
          <Input label={mode === 'add' ? t('增加量（额度）') : t('调整量（额度）')} value={amount} onChange={(event) => setAmount(event.target.value)}
            inputMode={mode === 'add' ? 'numeric' : undefined}
            placeholder={mode === 'add' ? '100' : '+100 / -100'} autoFocus />
          <Input label={t(amount.trimStart().startsWith('-') ? '调整原因' : '调整原因（可选）')} value={reason} onChange={(event) => setReason(event.target.value)} />
        </>
      )}
    </FormDialog>
  );
}

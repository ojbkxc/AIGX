import { useEffect, useRef, useState } from 'react';
import Badge from '../../../components/ui/Badge';
import Button from '../../../components/ui/Button';
import Modal from '../../../components/ui/Modal';
import { accountRpmPolicy } from '../api';
import type { Account } from '../types';
import { UUID } from '../types';
import type { AccountLimiterRule } from '../configTypes';
import { errorReason, formatWindowSeconds, useCellsT } from './utils';
import './cells.css';

export type AccountLimitsCellProps = {
  account: Account;
  rpmPolicyText?: string;
  /**
   * 持久化回调：参数为**清除后应保留的规则数组**
   * （清除全部传 `[]`；清除单条传去掉该条后的剩余规则）。
   * 父组件可直接 `updateAccountConfig(signal, account, { limiters: rules.length ? rules : null })`。
   */
  onClearLimits?: (rules: AccountLimiterRule[]) => Promise<void>;
  disabled?: boolean;
};

type RpmPolicy = Awaited<ReturnType<typeof accountRpmPolicy>>;

export default function AccountLimitsCell({ account, rpmPolicyText, onClearLimits, disabled = false }: AccountLimitsCellProps) {
  const t = useCellsT();
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<RpmPolicy | null>(null);
  const [rpmLoading, setRpmLoading] = useState(false);
  const [rpmError, setRpmError] = useState('');
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState('');
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set());
  const rpmReqRef = useRef<AbortController | null>(null);

  const allRules = account.limiters ?? [];
  const rules = allRules.filter(rule => !removedIds.has(rule.id));
  const tRef = useRef(t);
  tRef.current = t;
  const maxRpm = account.maxRpm;
  const rpmWaitSeconds = account.rpmWaitSeconds;

  useEffect(() => {
    setRemovedIds(new Set());
  }, [account.limiters]);

  useEffect(() => {
    if (!open) return;
    const translate = tRef.current;
    if (!UUID.test(account.id)) {
      setRpmError(translate('当前账号 ID 非标准 UUID，跳过在线 RPM 策略读取。'));
      return;
    }
    const controller = new AbortController();
    rpmReqRef.current = controller;
    setRpmLoading(true);
    setRpmError('');
    void accountRpmPolicy(controller.signal, account.id).then(
      result => {
        if (controller.signal.aborted) return;
        setPolicy(result);
        setRpmLoading(false);
      },
      error => {
        if (controller.signal.aborted) return;
        setRpmError(errorReason(error) || translate('无法读取 RPM 策略。'));
        setRpmLoading(false);
      },
    );
    return () => {
      controller.abort();
      rpmReqRef.current = null;
    };
  }, [open, account.id]);

  const runClear = async (remaining: AccountLimiterRule[], removeIds: string[]) => {
    if (!onClearLimits || clearing || disabled) return;
    setClearing(true);
    setClearError('');
    try {
      await onClearLimits(remaining);
      setRemovedIds(prev => {
        const next = new Set(prev);
        removeIds.forEach(id => next.add(id));
        return next;
      });
    } catch (error) {
      setClearError(t('清除限流失败：{{reason}}', { reason: errorReason(error) || t('未知错误') }));
    } finally {
      setClearing(false);
    }
  };

  const kindLabel = (kind: AccountLimiterRule['kind']): string => {
    if (kind === 'token') return t('Token 窗口');
    if (kind === 'request') return t('请求次数');
    return t('低余额停用');
  };

  const clearDisabled = !onClearLimits || clearing || disabled || rules.length === 0;
  const clearTitle = !onClearLimits
    ? t('父组件未提供持久化回调，无法清除')
    : rules.length === 0
      ? t('当前没有可清除的限制器规则')
      : t('清除该账号的全部限制器规则');

  const badgeText = rules.length > 0
    ? t('{{n}} 条规则', { n: rules.length })
    : maxRpm && maxRpm > 0
      ? `${maxRpm} RPM`
      : t('无限制器规则');

  return (
    <div className="pa-cell-stack">
      <div className="pa-cell-box">
        <Button size="xs" variant="ghost" aria-haspopup="dialog" aria-expanded={open} title={t('点击查看限流明细')} onClick={() => setOpen(true)}>
          <Badge tone={rules.length > 0 || (maxRpm ?? 0) > 0 ? 'warning' : 'neutral'}>{badgeText}</Badge>
        </Button>
        {rules.length > 0 && maxRpm && maxRpm > 0 ? <span className="pa-cell-muted">{maxRpm} RPM</span> : null}
      </div>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('限流明细')}
        size="md"
        footer={(
          <>
            <Button
              size="sm"
              variant="danger"
              disabled={clearDisabled}
              title={clearTitle}
              onClick={() => { void runClear([], rules.map(rule => rule.id)); }}
            >
              {clearing ? t('清除中…') : t('清除全部限制器')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setOpen(false)}>{t('关闭')}</Button>
          </>
        )}
      >
        <section className="pa-section-block" aria-label={t('RPM 策略')}>
          <h3>{t('RPM 策略')}</h3>
          {rpmPolicyText ? <p>{rpmPolicyText}</p> : null}
          {rpmLoading ? <p className="pa-cell-muted">{t('正在读取 RPM 策略…')}</p> : null}
          {rpmError ? <p className="pa-cell-muted" role="status">{t('RPM 策略读取失败：{{reason}}', { reason: rpmError })}</p> : null}
          {policy ? (
            <div>
              <p>
                {policy.max_rpm > 0
                  ? t('每分钟出站尝试上限：{{rpm}} RPM', { rpm: policy.max_rpm })
                  : t('每分钟出站尝试上限：0（RPM 策略已关闭）')}
              </p>
              <p className="pa-cell-muted">
                {t('策略修订号：{{rev}}', { rev: policy.policy_revision })}
                {' · '}{policy.storage_supports_enable ? t('存储支持启用策略') : t('当前存储不支持开启策略')}
              </p>
            </div>
          ) : null}
          <p className="pa-cell-muted">
            {maxRpm !== undefined && maxRpm !== null ? `${t('配置 maxRpm')}：${maxRpm}` : ''}
            {rpmWaitSeconds !== undefined && rpmWaitSeconds !== null ? ` · ${t('rpmWaitSeconds')}：${rpmWaitSeconds} ${t('秒')}` : ''}
          </p>
          <p className="pa-cell-muted">{t('统计原生插件对话的出站尝试，每次重试单独计数；超限直接拒绝，不排队。')}</p>
        </section>

        <section className="pa-section-block" aria-label={t('限制器规则')}>
          <h3>{t('限制器规则')}</h3>
          {rules.length ? rules.map(rule => (
            <div key={rule.id} className="pa-usage-card" data-rule-id={rule.id}>
              <div className="pa-usage-card-head">
                <strong>{kindLabel(rule.kind)}</strong>
                <Badge tone={rule.enabled ? 'success' : 'neutral'}>{rule.enabled ? t('已启用') : t('已停用')}</Badge>
              </div>
              <div className="pa-usage-card-sub">
                {t('阈值')}：{rule.threshold}
                {rule.kind !== 'low_balance' ? ` · ${t('窗口')}：${formatWindowSeconds(rule.window_seconds, t)}` : ''}
                {rule.condition ? ` · ${t('条件')}：${rule.condition}` : ''}
              </div>
              <div className="pa-cell-box" style={{ marginTop: 6 }}>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!onClearLimits || clearing || disabled}
                  title={!onClearLimits ? t('父组件未提供持久化回调，无法清除') : t('清除该条限制器')}
                  onClick={() => { void runClear(rules.filter(item => item.id !== rule.id), [rule.id]); }}
                >
                  {t('清除')}
                </Button>
              </div>
            </div>
          )) : <p className="pa-cell-muted">{t('未配置多条件限制器规则。')}</p>}
          {!onClearLimits ? <p className="pa-cell-muted">{t('父组件未提供持久化回调，无法清除')}</p> : null}
          {clearError ? <p role="alert" className="pa-cell-error">{clearError}</p> : null}
        </section>
      </Modal>
    </div>
  );
}

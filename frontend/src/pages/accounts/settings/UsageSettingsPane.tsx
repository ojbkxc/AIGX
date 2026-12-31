import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BalanceQueryScheduleModal } from '../../../components/BalanceQuerySchedulePanel';
import Button from '../../../components/ui/Button';
import Switch from '../../../components/ui/Switch';
import { apiExport } from './apiAccess';
import type { AccountUsageQueryConfig } from '../configTypes';
import type { Account } from '../types';
import AccountUsageSchedule from '../AccountUsageSchedule';
import { usageSummary } from '../safeUsageReadings';
import type { SettingsDraft, IntervalUnit } from './draft';
import {
  USAGE_MAX_RETRIES,
  USAGE_MAX_TIMEOUT,
  USAGE_MAX_SECONDS,
  USAGE_MIN_SECONDS,
  USAGE_MIN_TIMEOUT,
  verifySavedFields,
  isNewerSettingsReceipt,
  intervalSecondsOf,
  usageCredentialConfigured,
} from './draft';
import { ensureSettingsI18n, translateWithVars } from './settingsI18n';

export default function UsageSettingsPane({
  account,
  draft,
  onChange,
  disabled,
  dirty,
  error,
  onSaving,
  onCredentialCleared,
}: {
  account: Account;
  draft: SettingsDraft;
  onChange: (patch: Partial<SettingsDraft>) => void;
  disabled: boolean;
  dirty: boolean;
  error?: string;
  onSaving?: (busy: boolean) => void;
  onCredentialCleared: (saved: Account) => void;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  const [showPacing, setShowPacing] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [clearNotice, setClearNotice] = useState('');
  const clearRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { clearRequest.current?.abort(); }, []);

  const queryFn = apiExport('querySingleAccountUsage');
  const [queryState, setQueryState] = useState<
    { kind: 'idle' } | { kind: 'loading' } | { kind: 'done'; text: string } | { kind: 'error'; text: string }
  >({ kind: 'idle' });
  const queryAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    setQueryState({ kind: 'idle' });
    return () => { queryAbort.current?.abort(); queryAbort.current = null; };
  }, [account.id, account.tenant_id, account.provider, account.generation, account.revision]);

  const runQuery = async () => {
    if (!queryFn || queryAbort.current || dirty || disabled) return;
    const controller = new AbortController();
    queryAbort.current = controller;
    setQueryState({ kind: 'loading' });
    try {
      const row = await queryFn(controller.signal, account.id);
      if (row.account_id !== account.id || row.provider !== account.provider) throw new Error('Invalid account usage receipt');
      if (!controller.signal.aborted) setQueryState({ kind: 'done', text: usageSummary(row, key => t(key)) });
    } catch {
      if (!controller.signal.aborted) setQueryState({ kind: 'error', text: t('余额 / 用量查询失败。') });
    } finally {
      if (queryAbort.current === controller) queryAbort.current = null;
    }
  };

  const cancelQuery = () => {
    queryAbort.current?.abort();
    queryAbort.current = null;
    setQueryState({ kind: 'idle' });
  };

  const seconds = intervalSecondsOf(draft);
  const configured = usageCredentialConfigured(account);

  const clearCredential = async () => {
    if (!clearConfirm || dirty || disabled || clearRequest.current || !account.usageQuery) return;
    const controller = new AbortController();
    clearRequest.current = controller;
    setClearBusy(true);
    onSaving?.(true);
    setClearNotice('');
    try {
      const updateFn = apiExport('updateAccountConfig');
      if (!updateFn) throw new Error(t('当前后端不支持保存以下字段：{{fields}}').replace('{{fields}}', 'usageQuery'));
      // This PATCH replaces the entire query config. Preserve optional fields as
      // stored, never submit defaults, screen-only flags or unrelated drafts.
      const { interval_seconds, timeout_seconds, retry_count, credential_mode, low_balance_threshold } = account.usageQuery;
      const nextUsage: AccountUsageQueryConfig = {
        interval_seconds, timeout_seconds, retry_count, credential_mode, low_balance_threshold, credential_value: '',
      };
      const patch = { usageQuery: nextUsage };
      const saved = await updateFn(controller.signal, account, patch);
      if (controller.signal.aborted) return;
      if (!isNewerSettingsReceipt(saved, account)
        || saved.usageQuery?.credential_configured !== false || !verifySavedFields(saved, patch).ok) {
        throw new Error(t('保存结果未确认，请刷新后核对设置'));
      }
      onCredentialCleared(saved);
      setClearConfirm(false);
      setClearNotice(t('已清除查询凭证'));
    } catch (err) {
      if (!controller.signal.aborted) setClearNotice(translateWithVars(t, '清除失败：{{message}}', { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      if (clearRequest.current === controller) clearRequest.current = null;
      if (!controller.signal.aborted) { setClearBusy(false); onSaving?.(false); }
    }
  };

  return (
    <div className="pa-settings">
      {dirty && <p className="pa-dirty-hint" role="status">{t('概览页有未保存修改，请先保存或放弃后再执行此操作。')}</p>}
      <div className="pa-field">
        <span>{t('自动查询余额')}</span>
        <Switch
          checked={draft.usageEnabled}
          disabled={disabled}
          ariaLabel={t('自动查询余额')}
          onChange={next => onChange({ usageEnabled: next })}
        />
        <small className="pa-muted">{t('允许此账号参加定时查询。还需在下方单独开启查询计划。')}</small>
      </div>

      <label className="pa-field">
        <span>{t('查询间隔')}</span>
        <div className="pa-login-actions" style={{ alignItems: 'center', flexWrap: 'nowrap' }}>
          <input
            className="pa-input"
            type="number"
            min={0}
            step={1}
            value={draft.intervalInput}
            disabled={disabled || !draft.usageEnabled}
            aria-label={t('查询间隔')}
            onChange={event => onChange({ intervalInput: event.target.value })}
          />
          <select
            className="pa-input"
            value={draft.unit}
            disabled={disabled || !draft.usageEnabled}
            aria-label={t('间隔单位')}
            onChange={event => onChange({ unit: event.target.value as IntervalUnit })}
          >
            <option value="seconds">{t('秒')}</option>
            <option value="minutes">{t('分钟')}</option>
            <option value="hours">{t('小时')}</option>
          </select>
        </div>
        <small className="pa-muted">
          {t('账号偏好为 30 秒至 24 小时，实际执行间隔以已授权的查询计划为准。')}
          {draft.usageEnabled && Number.isFinite(seconds) && seconds > 0
            ? ` · ${translateWithVars(t, '换算后 {{seconds}} 秒', { seconds })}`
            : ''}
          {` (${USAGE_MIN_SECONDS}s–${USAGE_MAX_SECONDS}s)`}
        </small>
      </label>

      {draft.usageEnabled && draft.scheduleMode && <div className="pa-field">
        <span>{t('调度模式')}</span>
        <div className="pa-login-actions">
          <select className="pa-input" value={draft.scheduleMode} aria-label={t('调度模式')} disabled={disabled}
            onChange={event => onChange({ scheduleMode: event.target.value === 'fixed' ? 'fixed' : 'global' })}>
            <option value="global">{t('遵循全局调度策略（默认）')}</option>
            <option value="fixed">{t('严格按固定间隔')}</option>
          </select>
          {draft.scheduleMode === 'global' && <Button type="button" size="sm" variant="outline"
            disabled={disabled} onClick={() => setShowPacing(true)}>{t('调整全局策略')}</Button>}
        </div>
        <small className="pa-muted">{draft.scheduleMode === 'fixed'
          ? t('按已授权计划的间隔查询，跳过全局补查、降频和错峰。')
          : t('允许全局策略调整已授权计划的查询时间。')}</small>
        <small className="pa-muted">{t('账号版本变化后，请重新读取计划，核对绑定后再启用。')}</small>
      </div>}
      {showPacing && <BalanceQueryScheduleModal onClose={() => setShowPacing(false)} />}

      <label className="pa-field">
        <span>{t('整轮查询时限')}</span>
        <input
          className="pa-input"
          type="number"
          min={USAGE_MIN_TIMEOUT}
          max={USAGE_MAX_TIMEOUT}
          step={1}
          value={draft.timeoutInput}
          disabled={disabled}
          aria-label={t('整轮查询时限')}
          onChange={event => onChange({ timeoutInput: event.target.value })}
        />
        <small className="pa-muted">{t('秒；默认 60 秒（范围 15–180 秒），包含重试等待，多步骤查询可适当延长。')}</small>
      </label>

      <label className="pa-field">
        <span>{t('失败重试次数')}</span>
        <input
          className="pa-input"
          type="number"
          min={0}
          max={USAGE_MAX_RETRIES}
          step={1}
          value={draft.retriesInput}
          disabled={disabled}
          aria-label={t('失败重试次数')}
          onChange={event => onChange({ retriesInput: event.target.value })}
        />
        <small className="pa-muted">{t('仅用于手动查询，任务和预热检查不会自动重试。')}</small>
      </label>

      <div className="pa-field-group">
        <label className="pa-field">
          <span>{t('查询凭证方案')}</span>
          <select
            className="pa-input"
            value={draft.credentialMode}
            disabled={disabled}
            aria-label={t('查询凭证方案')}
            onChange={event => {
              const mode = event.target.value;
              setClearConfirm(false);
              onChange({ credentialMode: mode, ...(mode === 'custom' ? {} : { credentialDraft: '' }) });
            }}
          >
            <option value="default">{t('默认（使用登录凭证）')}</option>
            <option value="custom">{t('自定义查询凭证')}</option>
          </select>
        </label>
        {draft.credentialMode === 'custom' && (
          <div className="pa-field">
            <div className="pa-login-actions" style={{ justifyContent: 'space-between' }}>
              <span>{t('自定义凭证')}</span>
              <small className="pa-muted">{configured ? t('已配置') : t('未配置')}</small>
            </div>
            <input
              className="pa-input"
              type="password"
              autoComplete="new-password"
              value={draft.credentialDraft}
              disabled={disabled}
              placeholder={configured ? t('已配置查询凭证（明文不回显）；留空保持原凭证，输入新值则替换。') : t('一般留空即可复用登录凭证；只有特殊方案需要单独填写。')}
              aria-label={t('自定义凭证')}
              onChange={event => onChange({ credentialDraft: event.target.value })}
            />
            {configured && !clearConfirm && (
              <Button type="button" size="sm" variant="ghost" disabled={disabled || dirty || clearBusy} onClick={() => setClearConfirm(true)}>
                {t('清除查询凭证')}
              </Button>
            )}
            {clearConfirm && (
              <div role="group" aria-label={t('清除查询凭证')}>
                <p className="pa-muted">{t('确认清除查询凭证？清除后立即生效，不受底部保存按钮控制。')}</p>
                <div className="pa-login-actions">
                  <Button type="button" size="sm" variant="danger" disabled={disabled || dirty || clearBusy} onClick={() => void clearCredential()}>
                    {clearBusy ? t('保存中…') : t('确认清除查询凭证')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={clearBusy} onClick={() => setClearConfirm(false)}>
                    {t('取消')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        {clearNotice && <p role="status" className="pa-muted">{clearNotice}</p>}
      </div>

      <label className="pa-field">
        <span>{t('低余额告警阈值')}</span>
        <input
          className="pa-input"
          type="number"
          min={0}
          step="any"
          value={draft.lowBalanceInput}
          disabled={disabled}
          aria-label={t('低余额告警阈值')}
          onChange={event => onChange({ lowBalanceInput: event.target.value })}
        />
        <small className="pa-muted">{t('余额低于该数值时告警；留空表示不设置阈值。')}</small>
      </label>

      {error && <p role="alert" className="pa-dirty-hint">{t(error)}</p>}
      <p className="pa-muted">{t('余额读数也是限制器余额规则的数据来源。')}</p>

      <section className="pa-settings" aria-label={t('立即查询')}>
        <div className="pa-login-actions">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!queryFn || disabled || dirty || queryState.kind === 'loading'}
            onClick={() => void runQuery()}
          >
            {queryState.kind === 'loading' ? t('查询中…') : t('立即查询')}
          </Button>
          {queryState.kind === 'loading' && (
            <Button type="button" size="sm" variant="ghost" onClick={cancelQuery}>{t('取消查询')}</Button>
          )}
        </div>
        {!queryFn && <p className="pa-muted">{t('当前环境不支持立即查询接口。')}</p>}
        {queryState.kind === 'done' && <p role="status">{queryState.text}</p>}
        {queryState.kind === 'error' && <p role="alert">{queryState.text}</p>}
      </section>

      <AccountUsageSchedule
        key={JSON.stringify([account.id, account.revision, account.generation, account.tenant_id])}
        account={account}
        disabled={disabled || dirty}
        onSaving={onSaving ?? (() => undefined)}
      />
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Switch from '../../../components/ui/Switch';
import { authHeaders } from '../../../api/auth-session';
import { ACCOUNT_CONCURRENCY_MAX } from '../configTypes';
import { displayName, sourceLabel } from '../mappers';
import type { Account } from '../types';
import type { SettingsDraft } from './draft';
import { allowRouteSkipSupported } from './draft';
import { ensureSettingsI18n, translateWithVars } from './settingsI18n';

type UserAgentPreset = { id: string; name: string; ua: string };

/** 后端 `/api/client-identification` 不可用时仍提供常用客户端预置（真实 UA 字符串，可直接发送）。 */
export const COMMON_UA_PRESETS: UserAgentPreset[] = [
  { id: 'claude-code', name: 'Claude Code', ua: 'claude-cli/2.0.0 (external, cli)' },
  { id: 'codex-cli', name: 'Codex CLI', ua: 'codex_cli_rs/0.40.0' },
  { id: 'opencode', name: 'OpenCode', ua: 'opencode/0.6.0' },
  { id: 'chrome-win', name: 'Chrome (Windows)', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  { id: 'chrome-mac', name: 'Chrome (macOS)', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  { id: 'curl', name: 'curl', ua: 'curl/8.10.1' },
];

function useUserAgentPresets(): UserAgentPreset[] {
  const [presets, setPresets] = useState<UserAgentPreset[]>(COMMON_UA_PRESETS);
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    fetch('/api/client-identification', {
      headers: { ...authHeaders(), Accept: 'application/json' },
      signal: controller.signal,
    }).then(
      async response => {
        if (!response.ok) return;
        const body: unknown = await response.json().catch(() => null);
        if (!body || typeof body !== 'object') return;
        const raw = (body as { data?: { builtins?: unknown }; builtins?: unknown }).builtins
          ?? (body as { data?: { builtins?: unknown } }).data?.builtins;
        if (!Array.isArray(raw)) return;
        const list: UserAgentPreset[] = [];
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const entry = item as { id?: unknown; name?: unknown; ua?: unknown };
          if (typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.ua === 'string' && entry.ua.trim()) {
            list.push({ id: entry.id, name: entry.name, ua: entry.ua.trim() });
          }
        }
        if (alive && list.length) setPresets(list);
      },
      () => { /* 接口不存在时保留常用预置 */ },
    );
    return () => { alive = false; controller.abort(); };
  }, []);
  return presets;
}

export default function BasicSettingsPane({
  account,
  draft,
  onChange,
  disabled,
  groups,
  groupListId,
  errors,
  concurrencyDefault,
  supportsAllowRouteSkip,
}: {
  account: Account;
  draft: SettingsDraft;
  onChange: (patch: Partial<SettingsDraft>) => void;
  disabled: boolean;
  groups: string[];
  groupListId: string;
  errors: Partial<Record<string, string>>;
  concurrencyDefault: number;
  supportsAllowRouteSkip?: boolean;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  const presets = useUserAgentPresets();
  const statusSwitchable = account.status === 'active' || account.status === 'disabled';
  const routeSkipSupported = allowRouteSkipSupported(account, supportsAllowRouteSkip);
  const matchedPreset = presets.find(item => item.ua === draft.userAgent)?.id ?? '';

  return (
    <div className="pa-settings">
      <section className="pa-field-group" aria-label={t('账号信息')}>
        <h3 style={{ margin: '0 0 4px', fontSize: 13 }}>{t('账号信息')}</h3>
        <label className="pa-field">
          <span>{t('备注名（可选，仅用于展示，不参与路由或凭据）')}</span>
          <input
            className="pa-input"
            value={draft.label}
            maxLength={100}
            disabled={disabled || account.status === 'revoked'}
            placeholder={sourceLabel(account.source_lock)}
            onChange={event => onChange({ label: event.target.value })}
          />
          <small className="pa-muted">{t('留空即清除备注名。')}</small>
        </label>

        <label className="pa-field">
          <span>{t('自定义分组（可选，仅用于账号页筛选与展示）')}</span>
          <input
            className="pa-input"
            value={draft.group}
            maxLength={100}
            list={groupListId}
            disabled={disabled || account.status === 'revoked'}
            placeholder={t('例如：主力 / 备用')}
            onChange={event => onChange({ group: event.target.value })}
          />
          {groups.length > 0 && (
            <datalist id={groupListId}>
              {groups.map(name => <option key={name} value={name} />)}
            </datalist>
          )}
          <small className="pa-muted">{t('留空即清除分组。')}</small>
        </label>

        <div className="pa-field">
          <span>{t('账号 ID')}</span>
          <code>{account.id}</code>
        </div>

        <div className="pa-field">
          <span>{t('启用账号')}</span>
          <Switch
            checked={draft.enabled}
            disabled={disabled || !statusSwitchable}
            ariaLabel={t('启用账号')}
            title={statusSwitchable ? t('关闭后不参与转发，余额查询不受影响。') : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
            onChange={next => onChange({ enabled: next })}
          />
          <small className="pa-muted">
            {statusSwitchable ? t('关闭后不参与转发，余额查询不受影响。') : t('当前状态不支持开关（待登录 / 已撤销请在操作列处理）')}
          </small>
        </div>
      </section>

      <section className="pa-field-group" aria-label={t('转发行为')}>
        <h3 style={{ margin: '0 0 4px', fontSize: 13 }}>{t('转发行为')}</h3>
        <div className="pa-field">
          <span>{t('失败后允许换号')}</span>
          <Switch
            checked={draft.allowRouteSkip}
            disabled={disabled}
            ariaLabel={t('失败后允许换号')}
            title={t('关闭后，该账号转发失败时返回本次错误，不再顺延其他账号。禁用、无凭证和限制器等保护仍生效。')}
            onChange={next => onChange({ allowRouteSkip: next })}
          />
          <small className="pa-muted">{t('关闭后，该账号转发失败时返回本次错误，不再顺延其他账号。禁用、无凭证和限制器等保护仍生效。')}</small>
          {!routeSkipSupported && (
            <small className="pa-muted">{t('当前后端未提供失败后换号开关的保存字段，勾选仅保留在草稿中，保存时会如实提示未生效。')}</small>
          )}
        </div>

        <label className="pa-field">
          <span>{t('并发上限')}</span>
          <input
            className="pa-input"
            type="number"
            min={0}
            max={ACCOUNT_CONCURRENCY_MAX}
            step={1}
            value={draft.concurrency}
            disabled={disabled}
            aria-describedby={`${groupListId}-conc-hint`}
            onChange={event => onChange({ concurrency: event.target.value })}
          />
          <small id={`${groupListId}-conc-hint`} className="pa-muted">
            {t('达到上限后，将请求交给其他账号。范围 0–999，0 表示不限。')}
            {' '}
            {concurrencyDefault > 0
              ? translateWithVars(t, '0 = 按本家默认 {{default}}', { default: concurrencyDefault })
              : t('0 = 不限')}
          </small>
          {errors.maxConcurrent && <small role="alert" className="pa-dirty-hint">{t(errors.maxConcurrent)}</small>}
        </label>

        {(account.priority !== null && account.priority !== undefined || draft.priority !== '') && (
          <label className="pa-field">
            <span>{t('优先级')}</span>
            <input
              className="pa-input"
              type="number"
              step={1}
              value={draft.priority}
              disabled={disabled}
              onChange={event => onChange({ priority: event.target.value })}
            />
            {errors.priority && <small role="alert" className="pa-dirty-hint">{t(errors.priority)}</small>}
          </label>
        )}
      </section>

      <section className="pa-field-group" aria-label={t('请求标识')}>
        <h3 style={{ margin: '0 0 4px', fontSize: 13 }}>{t('请求标识')}</h3>
        <label className="pa-field">
          <span>User-Agent</span>
          <input
            className="pa-input"
            type="text"
            maxLength={1024}
            spellCheck={false}
            autoComplete="off"
            value={draft.userAgent}
            disabled={disabled}
            placeholder={t('留空使用该提供商默认值')}
            aria-label="User-Agent"
            onChange={event => onChange({ userAgent: event.target.value })}
          />
          <select
            className="pa-input"
            value={matchedPreset}
            disabled={disabled}
            aria-label={t('选择预置客户端')}
            onChange={event => {
              const nextId = event.target.value;
              if (!nextId) onChange({ userAgent: '' });
              else {
                const preset = presets.find(item => item.id === nextId);
                if (preset) onChange({ userAgent: preset.ua });
              }
            }}
          >
            <option value="">{matchedPreset ? t('不使用预置') : t('选择预置客户端')}</option>
            {presets.map(preset => (
              <option key={preset.id} value={preset.id}>{preset.name}</option>
            ))}
          </select>
          <small className="pa-muted">{t('用于当前账号的对话、余额查询、模型拉取等上游请求。留空使用提供商默认值；可选预置或直接填写。')}</small>
          {errors.userAgent && <small role="alert" className="pa-dirty-hint">{t(errors.userAgent)}</small>}
        </label>
      </section>
      <p className="pa-muted">{displayName(account)} · {account.provider}</p>
    </div>
  );
}

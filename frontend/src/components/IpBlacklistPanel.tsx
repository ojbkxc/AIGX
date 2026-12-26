import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { IpBanScope, IpBlacklistSettings, IpBlacklistSnapshot } from '../api/endpoints/panelSecurity';
import { useToast } from './Toast';
import { Switch } from './ui';

const MANUAL_DURATION_OPTIONS: Array<{ value: string; minutes: number | null }> = [
  { value: '5', minutes: 5 },
  { value: '15', minutes: 15 },
  { value: '60', minutes: 60 },
  { value: '1440', minutes: 1440 },
  { value: '0', minutes: null },
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function IpBlacklistPanel(): JSX.Element {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const addToast = useToast();
  const addToastRef = useRef(addToast);
  addToastRef.current = addToast;
  const [data, setData] = useState<IpBlacklistSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [maxFailuresInput, setMaxFailuresInput] = useState('5');
  const [banMinutesInput, setBanMinutesInput] = useState('5');
  const [manualIp, setManualIp] = useState('');
  const [manualDuration, setManualDuration] = useState('60');
  const [manualReason, setManualReason] = useState('');
  const pending = useRef(false);

  const formatRemaining = useCallback((seconds: number | null | undefined): string => {
    if (seconds === null || seconds === undefined) return tRef.current('永久');
    if (seconds <= 0) return tRef.current('即将解除');
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (hrs > 0) {
      return mins > 0
        ? tRef.current('剩余 {{h}} 小时 {{m}} 分钟', { h: hrs, m: mins })
        : tRef.current('剩余 {{h}} 小时', { h: hrs });
    }
    if (mins > 0) {
      return secs > 0
        ? tRef.current('剩余 {{m}} 分 {{s}} 秒', { m: mins, s: secs })
        : tRef.current('剩余 {{m}} 分钟', { m: mins });
    }
    return tRef.current('剩余 {{s}} 秒', { s: secs });
  }, []);

  const durationLabel = useCallback((value: string): string => {
    switch (value) {
      case '5': return tRef.current('5 分钟');
      case '15': return tRef.current('15 分钟');
      case '60': return tRef.current('1 小时');
      case '1440': return tRef.current('24 小时');
      case '0': return tRef.current('永久封禁');
      default: return tRef.current('1 小时');
    }
  }, []);

  const applySnapshot = useCallback((snap: IpBlacklistSnapshot | undefined | null): boolean => {
    if (!snap || typeof snap !== 'object' || !snap.settings) {
      setError(tRef.current('未能读取 IP 黑名单配置'));
      return false;
    }
    setData(snap);
    setMaxFailuresInput(String(snap.settings.maxFailures));
    setBanMinutesInput(String(snap.settings.banMinutes));
    return true;
  }, []);

  const load = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await api.getIpBlacklist();
      applySnapshot(res?.data);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, [applySnapshot]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveSettings(patch: Partial<IpBlacklistSettings>, successMsg?: string): Promise<void> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await api.saveIpBlacklistSettings(patch);
      if (applySnapshot(res?.data)) {
        addToastRef.current(successMsg || tRef.current('IP 黑名单配置已保存'));
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const saveThresholds = (): void => {
    const parsedMax = Number(maxFailuresInput.trim());
    const parsedMinutes = Number(banMinutesInput.trim());
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 100) {
      setError(tRef.current('连续失败阈值需在 1 到 100 次之间'));
      return;
    }
    if (!Number.isInteger(parsedMinutes) || parsedMinutes < 1 || parsedMinutes > 43200) {
      setError(tRef.current('基础封禁时长需在 1 到 43200 分钟之间'));
      return;
    }
    void saveSettings({ maxFailures: parsedMax, banMinutes: parsedMinutes });
  };

  async function handleManualBan(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending.current) return;
    const ip = manualIp.trim();
    if (!ip) {
      setError(tRef.current('请输入需要封禁的 IP 地址'));
      return;
    }
    const option = MANUAL_DURATION_OPTIONS.find(item => item.value === manualDuration);
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await api.banIpAddress({
        ip,
        durationMinutes: option ? option.minutes : 60,
        ...(manualReason.trim() ? { reason: manualReason.trim() } : {}),
      });
      if (applySnapshot(res?.data)) {
        setManualIp('');
        setManualReason('');
        addToastRef.current(tRef.current('已封禁 IP：{{ip}}', { ip }));
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function handleUnban(ip: string): Promise<void> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await api.unbanIpAddress(ip);
      if (applySnapshot(res?.data)) {
        addToastRef.current(tRef.current('已解封 IP：{{ip}}', { ip }));
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function handleClearAll(): Promise<void> {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await api.clearIpBlacklist();
      if (applySnapshot(res?.data)) {
        addToastRef.current(tRef.current('已清空 IP 黑名单'));
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const settings = data?.settings;
  const entries = data?.entries ?? [];
  const locked = busy || !settings;
  const baseMin = settings?.banMinutes ?? 5;
  const capMin = Math.max(data?.progressiveCapMinutes ?? 1440, baseMin);
  const step2 = Math.min(baseMin * 3, capMin);
  const step3 = Math.min(baseMin * 9, capMin);
  const thresholdsDirty = settings
    ? (maxFailuresInput.trim() !== String(settings.maxFailures) || banMinutesInput.trim() !== String(settings.banMinutes))
    : false;
  const scope: IpBanScope = settings?.scope === 'all' ? 'all' : 'panel';

  return (
    <div className="card" id="ip-blacklist-section">
      <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2>{tRef.current('IP 黑名单与防爆破')}</h2>
          <p className="card-subtitle">
            {tRef.current('连续登录失败自动封禁来源 IP（支持递增封禁、拦截范围与手动封禁/解封）；规则与封禁记录持久化保存，重启后依然生效。')}
          </p>
        </div>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void load()}>
          {tRef.current('刷新')}
        </button>
      </div>
      <div className="card-body">
        {error ? (
          <div className="error-message" role="alert" style={{ whiteSpace: 'pre-wrap', marginBottom: 12 }}>{error}</div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <div style={{ fontWeight: 500 }}>{tRef.current('连续登录失败自动封禁 IP')}</div>
              <div className="form-hint">{tRef.current('类似 Fail2ban，账号或密码连续输错达到阈值后自动封禁来源 IP')}</div>
            </div>
            <Switch
              id="ip-blacklist-enabled"
              ariaLabel={tRef.current('连续登录失败自动封禁 IP')}
              checked={settings?.enabled === true}
              disabled={locked}
              onChange={value => void saveSettings({ enabled: value })}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <div style={{ fontWeight: 500 }}>{tRef.current('递增封禁时长')}</div>
              <div className="form-hint">
                {tRef.current('24 小时内反复触发自动封禁时按 3 倍递增（例如 {{b1}} 分钟 → {{b2}} 分钟 → {{b3}} 分钟，上限 24 小时），登录成功或手动解封后重置', { b1: baseMin, b2: step2, b3: step3 })}
              </div>
            </div>
            <Switch
              id="ip-blacklist-progressive"
              ariaLabel={tRef.current('递增封禁时长')}
              checked={settings?.progressive === true}
              disabled={locked || !settings?.enabled}
              onChange={value => void saveSettings({ progressive: value })}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <div style={{ fontWeight: 500 }}>{tRef.current('豁免本机回环地址（127.0.0.1 / ::1）')}</div>
              <div className="form-hint">
                {tRef.current('防止本机调试或反向代理未配置透传时误封本机。若前置了 Nginx / Cloudflare，请在网关开启信任代理头以识别真实访客 IP。')}
              </div>
            </div>
            <Switch
              id="ip-blacklist-loopback"
              ariaLabel={tRef.current('豁免本机回环地址（127.0.0.1 / ::1）')}
              checked={settings?.exemptLoopback !== false}
              disabled={locked}
              onChange={value => void saveSettings({ exemptLoopback: value })}
            />
          </div>
        </div>

        <form className="settings-form" onSubmit={event => { event.preventDefault(); saveThresholds(); }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
            <div className="form-group">
              <label htmlFor="ip-blacklist-max-failures">{tRef.current('连续失败阈值（次）')}</label>
              <input
                id="ip-blacklist-max-failures"
                className="form-input"
                type="number"
                min={1}
                max={100}
                value={maxFailuresInput}
                disabled={locked || !settings?.enabled}
                onChange={event => setMaxFailuresInput(event.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="ip-blacklist-ban-minutes">{tRef.current('基础封禁时长（分钟）')}</label>
              <input
                id="ip-blacklist-ban-minutes"
                className="form-input"
                type="number"
                min={1}
                max={43200}
                value={banMinutesInput}
                disabled={locked || !settings?.enabled}
                onChange={event => setBanMinutesInput(event.target.value)}
              />
            </div>
          </div>
          <div className="form-group">
            <label htmlFor="ip-blacklist-scope">{tRef.current('拦截范围')}</label>
            <select
              id="ip-blacklist-scope"
              className="form-input"
              value={scope}
              disabled={locked}
              onChange={event => {
                const value = event.target.value;
                if (value === 'panel' || value === 'all') void saveSettings({ scope: value });
              }}
            >
              <option value="panel">{tRef.current('仅拦截管理面板（推荐）')}</option>
              <option value="all">{tRef.current('管理面板与 /v1 API 全部拦截')}</option>
            </select>
            <div className="form-hint">
              {scope === 'panel'
                ? tRef.current('仅拦截被封禁 IP 对管理面板登录与管理接口的访问，不影响正常的 /v1 API 转发。')
                : tRef.current('被封禁 IP 访问管理面板以及 /v1、/mcp 转发接口时都会被直接拒绝。')}
            </div>
          </div>
          <div className="settings-actions">
            <button type="button" className="btn btn-primary" disabled={locked || !settings?.enabled || !thresholdsDirty} onClick={saveThresholds}>
              {tRef.current('保存阈值')}
            </button>
          </div>
        </form>

        <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border-color, #e5e7eb)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            <strong>{tRef.current('手动封禁 IP')}</strong>
            {data?.clientIp ? (
              <span className="form-hint">{tRef.current('当前访问 IP：{{ip}}', { ip: data.clientIp })}</span>
            ) : null}
          </div>
          <form
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}
            onSubmit={event => { void handleManualBan(event); }}
          >
            <input
              aria-label={tRef.current('手动封禁 IP 地址')}
              className="form-input"
              value={manualIp}
              disabled={locked}
              placeholder={tRef.current('IP 地址（如 203.0.113.10）')}
              onChange={event => setManualIp(event.target.value)}
            />
            <select
              aria-label={tRef.current('封禁时长')}
              className="form-input"
              value={manualDuration}
              disabled={locked}
              onChange={event => setManualDuration(event.target.value)}
            >
              {MANUAL_DURATION_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>{durationLabel(option.value)}</option>
              ))}
            </select>
            <input
              aria-label={tRef.current('备注原因（可选）')}
              className="form-input"
              value={manualReason}
              disabled={locked}
              maxLength={200}
              placeholder={tRef.current('备注原因（可选）')}
              onChange={event => setManualReason(event.target.value)}
            />
            <button type="submit" className="btn btn-secondary" disabled={locked || !manualIp.trim()}>
              {tRef.current('封禁')}
            </button>
          </form>
        </div>

        <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border-color, #e5e7eb)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong>{tRef.current('当前封禁列表（{{n}}）', { n: entries.length })}</strong>
            {entries.length > 0 ? (
              <button type="button" className="btn btn-secondary" disabled={locked} onClick={() => void handleClearAll()}>
                {tRef.current('全部解封')}
              </button>
            ) : null}
          </div>
          {entries.length === 0 ? (
            <div className="form-hint" style={{ padding: '10px 0' }}>
              {settings ? tRef.current('当前没有被封禁的 IP') : tRef.current('加载中')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {entries.map(entry => (
                <div
                  key={entry.ip}
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '8px 0', borderBottom: '1px solid var(--border-color, #e5e7eb)' }}
                >
                  <div>
                    <div style={{ fontFamily: 'monospace', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                      <span>{entry.ip}</span>
                      <span className="badge">{entry.source === 'manual' ? tRef.current('手动封禁') : tRef.current('自动封禁')}</span>
                      {entry.strikes > 1 ? <span className="badge">{tRef.current('第 {{n}} 次', { n: entry.strikes })}</span> : null}
                      <span className="form-hint" style={{ fontFamily: 'inherit' }}>{formatRemaining(entry.remainingSeconds)}</span>
                    </div>
                    {entry.reason ? <div className="form-hint">{entry.reason}</div> : null}
                  </div>
                  <button type="button" className="btn btn-secondary" disabled={locked} onClick={() => void handleUnban(entry.ip)}>
                    {tRef.current('解封')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="form-hint" style={{ marginTop: 12 }}>
          {tRef.current('永久 CIDR 黑白名单规则请在下方「IP 管理」中维护。')}
        </div>
      </div>
    </div>
  );
}

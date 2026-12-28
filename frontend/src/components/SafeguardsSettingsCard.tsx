import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import { Switch } from './ui';

/**
 * Claude Code Auto mode 服务器端安全检查（/api/safeguards，对照 A2A `settings-safeguards.tsx`）。
 *
 * 数据源：GET/PUT `/api/safeguards`（`enabled` / `classifierModel` / `timeoutSecs`）。
 * 诚实口径（与后端 `src/safeguards` 一致）：
 * - 默认关闭；开启后只对携带 `dangerous_tool_use` safeguard 的 Anthropic `/v1/messages`
 *   请求生效（上游转发前剥离 `safeguards` 字段与 `dangerous-tool-use-2026-09-03` beta 标记）；
 * - 分类器模型必须是本网关可真实路由且已定价的模型：未填写或不可用时返回 `unsupported`
 *   （未做评估），绝不显示成「已保护」；超时或调用失败按 fail-closed 记 `unavailable`。
 */
export default function SafeguardsSettingsCard(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const tRef = useRef(t);
  tRef.current = t;
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [classifierModel, setClassifierModel] = useState('');
  const [timeoutSecs, setTimeoutSecs] = useState('20');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    setLoaded(false);
    try {
      const res = await api.getSafeguards();
      const d = res?.data;
      if (!d || typeof d.enabled !== 'boolean' || typeof d.classifierModel !== 'string') {
        throw new Error(tRef.current('安全检查配置响应缺少数据'));
      }
      setEnabled(d.enabled);
      setClassifierModel(d.classifierModel);
      setTimeoutSecs(String(d.timeoutSecs ?? 20));
      setLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (): Promise<void> => {
    const secs = Number(timeoutSecs);
    if (!Number.isInteger(secs) || secs < 5 || secs > 120) {
      setError(t('安全检查超时必须在 5~120 秒之间'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await api.saveSafeguards({
        enabled,
        classifierModel: classifierModel.trim(),
        timeoutSecs: secs,
      });
      const d = res?.data;
      if (!d || typeof d.enabled !== 'boolean') {
        throw new Error(t('保存失败：响应格式异常'));
      }
      setEnabled(d.enabled);
      setClassifierModel(d.classifierModel);
      setTimeoutSecs(String(d.timeoutSecs));
      addToast(t('安全检查设置已保存'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <div className="card-body">{t('加载中')}</div>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className="card">
        <div className="card-header"><h2>{t('Claude Code 安全检查（Auto mode）')}</h2></div>
        <div className="card-body">
          <div className="error-message" role="alert">{error || t('加载失败')}</div>
          <div className="settings-actions" style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-outline" onClick={() => void load()}>
              {t('重试')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="card" data-testid="safeguards-settings-card">
      <div className="card-header">
        <h2>{t('Claude Code 安全检查（Auto mode）')}</h2>
        <p className="card-subtitle">
          {t('开启后由网关调用分类器模型评估 Anthropic /v1/messages 携带的工具调用（dangerous_tool_use），并把 safeguard_results 注入响应。默认关闭。')}
        </p>
      </div>
      <div className="card-body">
        {error && <div className="error-message" role="alert">{error}</div>}
        <div className="settings-form">
          <div className="form-group" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Switch
              id="settings-safeguards-enabled"
              ariaLabel={t('启用 Auto mode 安全检查')}
              checked={enabled}
              disabled={saving}
              onChange={next => setEnabled(next)}
            />
            <span>{t('启用 Auto mode 安全检查')}</span>
          </div>

          <div className="form-group">
            <label htmlFor="settings-safeguards-model">{t('分类器模型（classifierModel）')}</label>
            <input
              id="settings-safeguards-model"
              className="form-input"
              value={classifierModel}
              onChange={e => setClassifierModel(e.target.value)}
              placeholder="claude-haiku-4-5"
              disabled={saving}
            />
            <div className="form-hint">
              {t('必须填写本网关已有渠道路由且已配置价格的模型名（分类器调用经网关真实路由鉴权与计费）。留空或模型不可用时，响应返回 unsupported 而非放行保护。')}
            </div>
          </div>

          <div className="form-group" style={{ maxWidth: 240 }}>
            <label htmlFor="settings-safeguards-timeout">{t('评估超时（秒，5-120）')}</label>
            <input
              id="settings-safeguards-timeout"
              className="form-input"
              type="number"
              min={5}
              max={120}
              value={timeoutSecs}
              onChange={e => setTimeoutSecs(e.target.value)}
              disabled={saving}
            />
          </div>

          <div className="form-hint">
            {t('开启后网关会在上游转发前剥离请求体 safeguards 字段和 anthropic-beta 中的 dangerous-tool-use-2026-09-03 标记（保留其它 beta）。分类器超时或偶发报错按 fail-closed 标记 unavailable，不会默认放行。')}
          </div>

          <div className="settings-actions">
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
              {saving ? t('保存中...') : t('保存安全检查设置')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

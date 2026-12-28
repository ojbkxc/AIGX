import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import { Switch } from './ui';

type LoadStatus = 'loading' | 'ready' | 'unavailable';

export default function QuotaApiPanel(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const tRef = useRef(t);
  tRef.current = t;
  const addToastRef = useRef(addToast);
  addToastRef.current = addToast;
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  const load = useCallback(async (showToast = false) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const res = await api.getQuotaApi();
      if (res?.data && typeof res.data.quotaApiEnabled === 'boolean') {
        setEnabled(res.data.quotaApiEnabled);
        setStatus('ready');
        if (showToast) addToastRef.current(tRef.current('额度快照只读接口设置已刷新'));
      } else {
        setStatus('unavailable');
      }
    } catch {
      setStatus('unavailable');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const save = async (next: boolean): Promise<void> => {
    if (pending.current || status !== 'ready') return;
    pending.current = true;
    setBusy(true);
    const previous = enabled;
    setEnabled(next);
    try {
      const res = await api.saveQuotaApi(next);
      if (!res?.data || typeof res.data.quotaApiEnabled !== 'boolean') {
        throw new Error(t('保存失败：响应格式异常'));
      }
      setEnabled(res.data.quotaApiEnabled);
      setStatus('ready');
      addToast(res.data.quotaApiEnabled ? t('额度快照只读接口已开启') : t('已关闭额度快照只读接口'));
    } catch (error) {
      setEnabled(previous);
      addToast(t('保存失败：{{message}}', { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const stateText = status === 'loading'
    ? t('加载中')
    : status === 'unavailable'
      ? t('未能读取额度快照只读接口设置，请稍后重试')
      : enabled
        ? t('已开启：有效网关 Key 可只读获取权限范围内的提供商额度汇总。')
        : t('未开启：GET /v1/quota 将返回禁用状态。');

  return (
    <div className="card" id="quota-api-section">
      <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2>{t('额度快照只读接口')}</h2>
          <p className="card-subtitle">
            {t('允许持有有效网关 API Key 的外部客户端只读查询本地缓存的提供商剩余额度（GET /v1/quota）')}
          </p>
        </div>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void load(true)}>
          {t('刷新')}
        </button>
      </div>
      <div className="card-body">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Switch
            id="settings-quota-api"
            ariaLabel={t('允许通过网关 API Key 读取本地缓存的提供商额度快照（GET /v1/quota）')}
            checked={enabled}
            disabled={status !== 'ready' || busy}
            onChange={next => void save(next)}
          />
          <span>{t('允许通过网关 API Key 读取本地缓存的提供商额度快照（GET /v1/quota）')}</span>
        </div>
        <div className="form-hint" style={{ marginTop: 10 }} role="status">{stateText}</div>
        <div className="form-hint" style={{ marginTop: 6 }}>
          {t('默认关闭。改动立即生效，不用重启；只读本地缓存绝不触发上游余额查询，也不返回渠道 ID 或凭据。需要浏览器跨域调用时仍需单独开启网关跨域访问。')}
        </div>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import Input from '../../../components/ui/Input';
import { authHeaders } from '../../../api/auth-session';
import type { AccountProxyConfig, AccountProxyMode, ProxyFormProps } from '../configTypes';
import { ensureSharedI18n } from './sharedI18n';
import './forms.css';

ensureSharedI18n();

/** A2A 每条候选都会真实出网，一轮轮询最多测 8 条。 */
const ROTATE_TEST_LIMIT = 8;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export type ProxyPoolItemLite = {
  id: string;
  name: string;
  enabled: boolean;
  protocol?: string;
  host?: string;
  port?: number;
};

type PoolState = 'idle' | 'loading' | 'loaded' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 解析代理池接口：AIGX `/api/proxy-pool` 为扁平 `{items}`，兼容上游 `{data:{items}}`。 */
export function parsePoolItems(body: unknown): ProxyPoolItemLite[] {
  if (!body || typeof body !== 'object') throw new Error('invalid proxy pool response');
  const root = body as Record<string, unknown>;
  const data = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined;
  const rawItems = root.items ?? data?.items;
  if (!Array.isArray(rawItems)) throw new Error('invalid proxy pool items');
  const items: ProxyPoolItemLite[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : item.id != null ? String(item.id) : '';
    if (!id) continue;
    items.push({
      id,
      name: typeof item.name === 'string' && item.name ? item.name : id,
      enabled: item.enabled !== false,
      protocol: typeof item.protocol === 'string' ? item.protocol : undefined,
      host: typeof item.host === 'string' ? item.host : undefined,
      port: typeof item.port === 'number' ? item.port : undefined,
    });
  }
  return items;
}

export function validateProxyUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return 'empty';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'invalid';
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return 'invalid';
  if (parsed.port && (!/^\d+$/.test(parsed.port) || Number(parsed.port) < 1 || Number(parsed.port) > 65_535)) {
    return 'invalid';
  }
  return null;
}

function poolItemLabel(item: ProxyPoolItemLite, t: (key: string) => string): string {
  const address = item.host ? ` (${item.protocol || 'http'}://${item.host}${item.port ? `:${item.port}` : ''})` : '';
  return `${item.name}${address}${item.enabled ? '' : ` · ${t('已禁用')}`}`;
}

export function ProxyForm({ value, onChange, disabled = false, showTest = true, batch = false }: ProxyFormProps) {
  const { t } = useTranslation();
  const current: AccountProxyConfig = value ?? { mode: 'direct' };
  const mode: AccountProxyMode = current.mode ?? 'direct';
  const url = current.url ?? '';
  const poolId = current.pool_id ?? '';
  const subscriptionUrl = current.subscription_url ?? '';
  const useSystem = current.use_system === true;

  const [pool, setPool] = useState<ProxyPoolItemLite[] | null>(null);
  const [poolState, setPoolState] = useState<PoolState>('idle');
  const [poolError, setPoolError] = useState('');
  const poolAbort = useRef<AbortController | null>(null);
  const poolSeq = useRef(0);

  const [testing, setTesting] = useState(false);
  const [testOutput, setTestOutput] = useState<{ ok: boolean; text: string } | null>(null);
  const [testedFingerprint, setTestedFingerprint] = useState('');
  const testAbort = useRef<AbortController | null>(null);

  const fingerprint = JSON.stringify([mode, url, poolId]);
  const latestFingerprint = useRef(fingerprint);
  latestFingerprint.current = fingerprint;

  const loadPool = useCallback(async () => {
    poolAbort.current?.abort();
    const controller = new AbortController();
    poolAbort.current = controller;
    const seq = ++poolSeq.current;
    setPoolState('loading');
    setPoolError('');
    try {
      const response = await fetch('/api/proxy-pool', {
        method: 'GET',
        headers: { ...authHeaders(), Accept: 'application/json' },
        signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message =
          body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
            ? String((body as { error: string }).error)
            : `HTTP ${response.status}`;
        throw new Error(message);
      }
      try {
        const items = parsePoolItems(body);
        if (seq !== poolSeq.current || controller.signal.aborted) return;
        setPool(items);
        setPoolState('loaded');
      } catch {
        if (seq !== poolSeq.current || controller.signal.aborted) return;
        setPool([]);
        setPoolState('error');
        setPoolError(t('代理池响应格式异常'));
      }
    } catch (error) {
      if (controller.signal.aborted || seq !== poolSeq.current) return;
      setPool([]);
      setPoolState('error');
      setPoolError(errorText(error));
    }
  }, [t]);

  useEffect(() => {
    if (mode === 'pool' || mode === 'round-robin') {
      if (poolState === 'idle') void loadPool();
    }
  }, [mode, poolState, loadPool]);

  useEffect(
    () => () => {
      poolAbort.current?.abort();
      testAbort.current?.abort();
    },
    [],
  );

  const emit = (patch: Partial<AccountProxyConfig>): void => {
    onChange({ ...current, ...patch });
  };

  const urlError = useMemo(() => {
    if (mode !== 'custom') return '';
    const code = validateProxyUrl(url);
    if (!code) return '';
    return code === 'empty' ? t('请先填写自定义代理 URL') : t('代理 URL 格式不正确（支持 http/https/socks5/socks5h，端口须为 1-65535）');
  }, [mode, t, url]);

  const enabledPoolCount = pool?.filter(item => item.enabled).length ?? 0;

  async function postProxyTest(body: Record<string, unknown>, signal: AbortSignal): Promise<{
    success: boolean;
    status?: number | string | null;
    ip?: string;
    durationMs?: number;
    error?: string | null;
  }> {
    const response = await fetch('/api/proxies/test', {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
          ? String((json as { error: string }).error)
          : `HTTP ${response.status}`;
      throw new Error(message);
    }
    const payload =
      json && typeof json === 'object' && (json as { data?: unknown }).data && typeof (json as { data: unknown }).data === 'object'
        ? ((json as { data: Record<string, unknown> }).data)
        : (json as Record<string, unknown> | null);
    if (!payload || typeof payload.success !== 'boolean') {
      throw new Error(t('代理池响应格式异常'));
    }
    const durationMsRaw = payload.duration_ms ?? payload.durationMs;
    const statusOk = payload.status === undefined || payload.status === null || payload.status === '' || (Number(payload.status) >= 200 && Number(payload.status) < 300);
    return {
      success: payload.success === true && statusOk,
      status: payload.status as number | string | null | undefined,
      ip: typeof payload.ip === 'string' ? payload.ip : undefined,
      durationMs: typeof durationMsRaw === 'number' ? durationMsRaw : undefined,
      error: typeof payload.error === 'string' ? payload.error : null,
    };
  }

  function formatTestSuccess(result: { status?: number | string | null; ip?: string; durationMs?: number }): string {
    const parts = [t('✅ 出口可用')];
    if (result.status !== undefined && result.status !== null && result.status !== '') parts.push(`HTTP ${String(result.status)}`);
    if (result.ip) parts.push(`${t('出口 IP')} ${result.ip}`);
    if (result.durationMs !== undefined) parts.push(`${result.durationMs}ms`);
    return parts.join(' · ');
  }

  async function runTest(): Promise<void> {
    if (testing) return;
    const startedFingerprint = fingerprint;
    setTestedFingerprint(startedFingerprint);
    if (mode === 'custom') {
      if (!url.trim()) {
        setTestOutput({ ok: false, text: t('请先填写自定义代理 URL') });
        return;
      }
      if (validateProxyUrl(url)) {
        setTestOutput({ ok: false, text: t('请先修正代理 URL 格式再测试') });
        return;
      }
    }
    if (mode === 'pool' && !poolId.trim()) {
      setTestOutput({ ok: false, text: t('请先选择代理池条目再测试') });
      return;
    }

    const controller = new AbortController();
    testAbort.current = controller;
    setTesting(true);
    setTestOutput(null);
    try {
      if (mode === 'round-robin') {
        let items = pool;
        if (items === null) {
          items = await (async () => {
            const res = await fetch('/api/proxy-pool', {
              method: 'GET',
              headers: { ...authHeaders(), Accept: 'application/json' },
              signal: controller.signal,
            });
            const json: unknown = await res.json().catch(() => null);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return parsePoolItems(json);
          })();
          setPool(items);
        }
        const candidates = items.filter(item => item.enabled).map(item => item.id);
        if (!candidates.length) {
          setTestOutput({ ok: false, text: t('轮询至少需要一个已启用的代理池条目才能测试') });
          return;
        }
        const targets = candidates.slice(0, ROTATE_TEST_LIMIT);
        let ok = 0;
        const failures: string[] = [];
        for (const id of targets) {
          if (controller.signal.aborted) return;
          const label = items.find(item => item.id === id)?.name || id;
          try {
            const result = await postProxyTest({ proxy: { source: 'pool', proxyId: id } }, controller.signal);
            if (result.success) ok += 1;
            else failures.push(`${label}(${result.error || (result.status ? `HTTP ${String(result.status)}` : t('❌ 连接失败'))})`);
          } catch (error) {
            if (controller.signal.aborted) return;
            failures.push(`${label}(${errorText(error)})`);
          }
        }
        if (controller.signal.aborted) return;
        const rest = candidates.length - targets.length;
        const head = `✅ ${ok}/${targets.length} ${t('个出口可用')}${rest > 0 ? `（${t('只测了前 8 个')}，+${rest}）` : ''}`;
        setTestOutput({
          ok: failures.length === 0,
          text: failures.length ? `${head} · ${failures.join('；')}` : head,
        });
        return;
      }

      const proxyBody: Record<string, unknown> =
        mode === 'direct'
          ? { proxy: null }
          : mode === 'pool'
            ? { proxy: { source: 'pool', proxyId: poolId.trim() } }
            : { proxy: url.trim() };
      const result = await postProxyTest(proxyBody, controller.signal);
      if (controller.signal.aborted) return;
      if (result.success) {
        setTestOutput({ ok: true, text: formatTestSuccess(result) });
      } else {
        const reason = result.error || (result.status ? `HTTP ${String(result.status)}` : t('❌ 连接失败'));
        setTestOutput({ ok: false, text: `❌ ${reason}` });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setTestOutput({ ok: false, text: `❌ ${errorText(error)}` });
    } finally {
      if (!controller.signal.aborted) setTesting(false);
    }
  }

  const visibleTestResult = testOutput && (testedFingerprint === fingerprint) ? testOutput : null;
  const modes: Array<{ value: AccountProxyMode; label: string }> = [
    { value: 'direct', label: t('直连') },
    { value: 'pool', label: t('代理池') },
    { value: 'round-robin', label: t('轮询') },
    { value: 'custom', label: t('自定义 URL') },
  ];

  return (
    <div className="aigx-proxy-form" data-mode={mode}>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} aria-label={t('代理方式')}>
        <legend className="aigx-proxy-muted" style={{ marginBottom: 6 }}>{t('代理方式')}</legend>
        <div className="aigx-proxy-modes">
          {modes.map(option => (
            <label key={option.value}>
              <input
                type="radio"
                name="proxy-mode"
                value={option.value}
                checked={mode === option.value}
                disabled={disabled}
                onChange={() => emit({ mode: option.value })}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {(mode === 'pool' || mode === 'round-robin') && (
        <div className="aigx-proxy-field">
          {mode === 'pool' ? (
            <div className="aigx-proxy-field-row">
              <label htmlFor="proxy-pool-select" style={{ fontSize: 12 }}>{t('代理池条目')}</label>
              <select
                id="proxy-pool-select"
                className="form-input"
                style={{ minWidth: 220 }}
                value={poolId}
                disabled={disabled || poolState === 'loading' || (pool !== null && pool.length === 0 && !poolId)}
                onChange={event => emit({ pool_id: event.currentTarget.value || null })}
              >
                <option value="">
                  {poolState === 'loading'
                    ? t('正在读取代理列表…')
                    : poolId && pool && !pool.some(item => item.id === poolId)
                      ? `${poolId}（${t('所选代理不在当前列表中')}）`
                      : t('请选择代理池条目')}
                </option>
                {poolId && pool && !pool.some(item => item.id === poolId) ? (
                  <option value={poolId}>{poolId}</option>
                ) : null}
                {(pool ?? []).map(item => (
                  <option key={item.id} value={item.id} disabled={!item.enabled && item.id !== poolId}>
                    {poolItemLabel(item, t)}
                  </option>
                ))}
              </select>
              <Button type="button" size="sm" variant="outline" disabled={disabled || poolState === 'loading'} onClick={() => void loadPool()}>
                {t('重新读取')}
              </Button>
            </div>
          ) : (
            <p className="aigx-proxy-muted">{t('轮询全部已启用的代理池条目（逐请求轮换出口）')}</p>
          )}
          {poolState === 'loading' && (
            <p className="aigx-proxy-muted" role="status">{t('正在加载代理池…')}</p>
          )}
          {poolState === 'error' && (
            <div className="aigx-proxy-field-row" role="alert">
              <span className="aigx-proxy-error">{t('读取失败')}：{poolError}</span>
              <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void loadPool()}>
                {t('重试')}
              </Button>
            </div>
          )}
          {poolState === 'loaded' && pool !== null && pool.length === 0 && (
            <p className="aigx-proxy-muted">{t('代理池暂无条目，请先在「网络代理」页添加出口')}</p>
          )}
          {mode === 'round-robin' && poolState === 'loaded' && (
            <p className="aigx-proxy-muted">{t('当前轮询范围：')}{enabledPoolCount} {t('个已启用出口')}</p>
          )}
        </div>
      )}

      {mode === 'custom' && (
        <>
          <Input
            label={t('代理 URL')}
            placeholder="http://127.0.0.1:7890 或 socks5://user:pass@127.0.0.1:1080"
            value={url}
            disabled={disabled}
            error={urlError || undefined}
            hint={!urlError ? t('支持 http://、https://、socks5://、socks5h://；认证信息可内嵌为 user:password@host:port') : undefined}
            onChange={event => emit({ url: event.currentTarget.value })}
          />
          {!batch && <Input
            label={t('Clash / 订阅地址')}
            placeholder="https://example.com/subscription"
            value={subscriptionUrl}
            disabled={disabled}
            hint={t('可选，用于记录关联的订阅来源')}
            onChange={event => emit({ subscription_url: event.currentTarget.value || null })}
          />}
        </>
      )}

      {!batch && <div className="aigx-proxy-field">
        <label className="aigx-proxy-inline-check">
          <input
            type="checkbox"
            checked={useSystem}
            disabled={disabled}
            onChange={event => emit({ use_system: event.currentTarget.checked })}
          />
          <span>{t('跟随系统代理')}</span>
        </label>
        <p className="aigx-proxy-muted">{t('开启后按系统代理设置出网（自定义 URL 模式下仅作记录）')}</p>
      </div>}

      {!batch && <p className="aigx-proxy-muted">{t('仅作用于当前账号的出网代理，保存后生效')}</p>}

      {showTest && (
        <div className="aigx-proxy-field">
          <div className="aigx-proxy-field-row">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || testing}
              loading={testing}
              onClick={() => void runTest()}
            >
              {testing ? t('测试中…') : t('测试出口')}
            </Button>
            {testing && <span className="aigx-proxy-muted" role="status">{t('正在连接上游…')}</span>}
          </div>
          {visibleTestResult && (
            <div
              role={visibleTestResult.ok ? 'status' : 'alert'}
              className={visibleTestResult.ok ? 'aigx-proxy-success' : 'aigx-proxy-error'}
            >
              {visibleTestResult.text}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ProxyForm;

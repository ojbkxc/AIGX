import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import type { ApiResponse, ChannelItem, ModelInfo, TokenItem } from '../../types';

function dataRows<T>(res: ApiResponse<T[]>): T[] {
  if (!res?.success || !Array.isArray(res.data)) throw new Error('gateway setup response');
  return res.data;
}

interface Verification {
  id: string;
  requestId: string;
  model: string;
  duration?: number;
}

interface SetupEvidence {
  channels: ChannelItem[];
  models: ModelInfo[];
  tokens: TokenItem[];
  logs: Record<string, unknown>[];
}

function usableModels(token: TokenItem, models: string[], now: number): string[] {
  if (
    token.status === 'disabled' || token.is_active === false ||
    (typeof token.expires_at === 'number' && token.expires_at > 0 && token.expires_at <= now) ||
    (typeof token.quota_limit === 'number' && token.quota_limit > 0 &&
      (token.used_quota ?? 0) >= token.quota_limit) || token.usage?.exceeded
  ) return [];
  const allowed = token.allowed_models;
  const limit = Array.isArray(allowed) ? allowed :
    typeof allowed === 'string' ? allowed.split(',').map((id) => id.trim()).filter(Boolean) : [];
  return models.filter((model) => limit.length === 0 || limit.includes(model));
}

/**
 * Configuration is only a hint. A dashboard chat test isn't a data-plane test:
 * a recorded 2xx using an eligible gateway key is required to mark verification.
 */
export function deriveGatewaySetup({ channels, models, tokens, logs }: SetupEvidence, now = Date.now() / 1000):
  { step: 0 | 1 | 2 | 3; verified?: Verification } {
  const modelIds = models.map(({ id }) => id).filter(Boolean);
  const eligible = new Map(tokens.map((token) => [String(token.id), usableModels(token, modelIds, now)]));
  const enabled = channels.filter((channel) => channel.status === 'enabled');
  const successful = logs.filter((row) => (
    typeof row.key_id === 'string' && typeof row.status_code === 'number' &&
    row.status_code >= 200 && row.status_code < 300 && !row.error_msg
  ));
  const channelReady = enabled.some((channel) =>
    (typeof channel.test_time === 'number' && channel.test_time > 0 && !channel.last_error) ||
    successful.some((row) => row.channel_id === channel.id));
  if (!channelReady) return { step: 0 };
  if (!modelIds.length) return { step: 1 };
  if (![...eligible.values()].some((allowed) => allowed.length)) return { step: 2 };

  for (const row of successful) {
    if (
      typeof row.id !== 'string' || typeof row.model !== 'string' ||
      typeof row.key_id !== 'string' || !eligible.get(row.key_id)?.includes(row.model) ||
      !enabled.some((channel) => channel.id === row.channel_id)
    ) continue;
    return {
      step: 3,
      verified: {
        id: row.id,
        requestId: typeof row.request_id === 'string' && row.request_id ? row.request_id : row.id,
        model: row.model,
        duration: typeof row.latency_ms === 'number' ? row.latency_ms : undefined,
      },
    };
  }
  return { step: 3 };
}

export default function GatewaySetup(): JSX.Element {
  const { t } = useTranslation();
  const titleId = useId();
  const evidence = useQuery({
    queryKey: ['dashboard', 'all', 'gateway-setup'],
    staleTime: 30_000,
    queryFn: async () => {
      const [channels, models, tokens, logs] = await Promise.all([
        api.listChannels(), api.listModels(), api.listTokens(),
        api.listRequestLogs({ page: 1, size: 20, status: 'ok' }),
      ]);
      return { channels: dataRows(channels), models: dataRows(models), tokens: dataRows(tokens), logs: dataRows(logs) };
    },
  });
  const { step, verified } = evidence.data && !evidence.isError ? deriveGatewaySetup(evidence.data) : {};
  const steps = [
    { label: t('渠道连通'), action: t('配置并测试渠道'), to: '/channels' },
    { label: t('模型可用'), action: t('启用模型'), to: '/model-manage' },
    { label: t('准备 API 密钥'), action: t('检查 API 密钥权限'), to: '/keys' },
    { label: t('验证真实请求'), action: t('打开 API 接入文档'), to: '/keys?tab=docs' },
  ];
  const current = step === undefined ? undefined : steps[step];
  return (
    <section className="gateway-setup" aria-labelledby={titleId}>
      <div className="gateway-setup-copy">
        <h2 id={titleId}>{verified ? t('网关请求已验证') : t('发出第一条网关请求')}</h2>
        {evidence.isPending && <p role="status">{t('正在读取网关接入状态…')}</p>}
        {evidence.isError && <p role="alert">{t('无法读取网关接入状态，请重试。')}</p>}
        {verified && (
          <p className="gateway-setup-receipt">
            <span>{verified.model}</span>
            {verified.duration !== undefined && <span>{verified.duration} ms</span>}
            <code title={verified.requestId}>{verified.requestId}</code>
          </p>
        )}
        {step !== undefined && current && !verified && (
          <>
            <ol className="gateway-setup-steps">
              {steps.map(({ label }, index) => (
                <li key={label} data-complete={index < step} aria-current={index === step ? 'step' : undefined}>
                  {label}
                </li>
              ))}
            </ol>
            {step === 3 && <p>{t('用自己的 API 密钥在客户端发送一条请求，再回到这里检查。后台聊天不代表 API 密钥验证通过。')}</p>}
          </>
        )}
      </div>
      <div className="gateway-setup-actions">
        {evidence.isError && <button type="button" className="btn btn-outline btn-sm" onClick={() => void evidence.refetch()}>{t('重试')}</button>}
        {verified && <Link className="btn btn-outline btn-sm" to={`/routing?request=${encodeURIComponent(verified.id)}`}>{t('查看此请求回放')}</Link>}
        {!verified && current && <Link className="btn btn-primary btn-sm" to={current.to}>{current.action}</Link>}
        {!verified && step === 3 && (
          <button type="button" className="btn btn-outline btn-sm" disabled={evidence.isFetching} onClick={() => void evidence.refetch()}>
            {t('检查测试结果')}
          </button>
        )}
      </div>
    </section>
  );
}

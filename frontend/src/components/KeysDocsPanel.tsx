/**
 * KeysDocsPanel — 接入文档面板（「API 密钥」页第二 Tab）。
 *
 * 2026-11-07 自原独立「文档」页并入（07 报告 E.3）：密钥与文档是同一件事的
 * 两半（拿 key → 怎么填），合并后少一个顶级菜单。内容三块不变：
 * 1. Base URL：管理员读网关监听地址（/api/gateway/settings 的 host/port，
 *    通配地址 0.0.0.0/::/127.0.0.1/localhost 时退回站点 origin）；普通用户
 *    无权读该端点（adminOnly），直接用 window.location.origin —— 与管理员
 *    的通配回退同一条路径，展示口径一致。
 * 2. 对话协议三种：OpenAI Chat Completions / OpenAI Responses /
 *    Anthropic Messages——每种的端点路径与鉴权头（后端三个数据面端点均在）。
 * 3. 模型列表：/api/models/available 是登录账号的目录；/v1/models 还会
 *    校验具体密钥并收窄目录。列表不是请求成功的保证。
 *
 * 角色分层结论（07 E.2）：上游无角色概念（单管理员桌面），AIGX 有角色分离，
 * 不能照抄单视图。本 Tab 对所有登录用户可见（Keys 走 ProtectedLayout）；
 * 管理员额外看到「网关监听/鉴权口径」卡片（gateway/settings 是 adminOnly）。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Copy, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { loadAvailableModels } from '../lib/models-cache';
import { useToast } from '../components/Toast';
import { Button, Card, EmptyState, Loading } from '../components/ui';
import { isAdmin } from '../lib/utils';
import type { GatewaySettingsItem, ModelInfo } from '../types';
// 样式沿用原文档页的 Docs.css（页面已删，CSS 唯一消费者迁到这里）
import '../pages/Docs.css';

/** 通配监听地址：不是客户端可访问的地址，显示站点 origin 更实用 */
const WILDCARD_HOSTS = ['0.0.0.0', '::', '::0', '127.0.0.1', 'localhost'];

interface ProtocolEntry {
  /** 协议名（客户端固定叫法，不翻译） */
  name: string;
  /** 数据面端点路径（相对 Base URL） */
  path: string;
  /** 鉴权头写法 */
  auth: string;
  /** i18n 键：用途说明 */
  noteKey: string;
}

const PROTOCOLS: ProtocolEntry[] = [
  {
    name: 'OpenAI Chat Completions',
    path: '/v1/chat/completions',
    auth: 'Authorization: Bearer <key>',
    noteKey: '多数 OpenAI 兼容客户端的默认协议',
  },
  {
    name: 'OpenAI Responses',
    path: '/v1/responses',
    auth: 'Authorization: Bearer <key>',
    noteKey: 'OpenAI 新协议（Codex、新版 SDK）',
  },
  {
    name: 'Anthropic Messages',
    path: '/v1/messages',
    auth: 'x-api-key: <key>',
    noteKey: 'Claude Code / Anthropic SDK',
  },
];

export default function KeysDocsPanel(): JSX.Element {
  const { t } = useTranslation();
  const admin = isAdmin();
  const addToast = useToast();

  // ── Base URL（管理员：网关监听地址；普通用户：站点 origin）──────────
  const [baseUrl, setBaseUrl] = useState('');
  const [gwHost, setGwHost] = useState('');
  const [gwPort, setGwPort] = useState<number | null>(null);
  useEffect(() => {
    if (!admin) {
      // 普通用户无权读 /api/gateway/settings（adminOnly）：站点 origin 就是
      // 客户端当前能访问的地址，与管理员读到通配监听时的回退口径一致。
      setBaseUrl(window.location.origin);
      return;
    }
    api.getGatewaySettings()
      .then((res) => {
        const gs = res?.data as GatewaySettingsItem | undefined;
        const host = gs?.host?.trim() || '';
        if (host && !WILDCARD_HOSTS.includes(host.toLowerCase())) {
          setGwHost(host);
          setGwPort(gs?.port ?? null);
          setBaseUrl(`http://${host}:${gs?.port ?? 8080}`);
        } else {
          // 通配地址：显示用户当前访问站点的 origin
          setBaseUrl(window.location.origin);
        }
      })
      .catch(() => setBaseUrl(window.location.origin));
  }, [admin]);

  // ── 复制（navigator.clipboard + toast 反馈；不支持时退化为选区复制）──
  const copyText = useCallback((text: string): void => {
    const ok = (): void => addToast(t('已复制'));
    const fail = (): void => addToast(t('复制失败'), 'error');
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(text).then(ok).catch(fail);
      return;
    }
    // 降级：临时 textarea + execCommand（file:// 或旧浏览器）
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(ta);
    copied ? ok() : fail();
  }, [addToast, t]);

  // ── 模型列表 ──────────────────────────────────────────────────
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelError, setModelError] = useState('');

  const loadModels = useCallback(async (): Promise<void> => {
    setLoadingModels(true);
    setModelError('');
    try {
      const res = await loadAvailableModels();
      setModels(Array.isArray(res?.data) ? res.data : []);
    } catch (err) {
      setModelError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingModels(false);
    }
  }, []);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  return (
    <div className="keys-docs">
      {/* SDK base paths differ; copying the root for an OpenAI client is misleading. */}
      <Card title={t('客户端 Base URL')}>
        <p className="docs-note">{t('OpenAI 兼容客户端（Chat Completions / Responses）')}</p>
        <div className="docs-endpoint-line">
          <code className="docs-code">{baseUrl ? baseUrl + '/v1' : '—'}</code>
          <Button
            variant="outline"
            size="sm"
            onClick={() => baseUrl && copyText(baseUrl + '/v1')}
            disabled={!baseUrl}
            aria-label={t('复制 OpenAI 地址')}
          >
            <Copy size={13} aria-hidden="true" /> {t('复制')}
          </Button>
        </div>
        <p className="docs-note">{t('Anthropic SDK / Claude Code（不带 /v1）')}</p>
        <div className="docs-endpoint-line">
          <code className="docs-code">{baseUrl || '—'}</code>
          <Button
            variant="outline"
            size="sm"
            onClick={() => baseUrl && copyText(baseUrl)}
            disabled={!baseUrl}
            aria-label={t('复制 Anthropic 地址')}
          >
            <Copy size={13} aria-hidden="true" /> {t('复制')}
          </Button>
        </div>
      </Card>

      {/* 对话协议 */}
      <Card title={t('对话协议（按客户端支持的类型选一行）')}>
        {PROTOCOLS.map((p) => (
          <div key={p.name} className="docs-protocol-row">
            <div className="docs-protocol-head">
              <span className="docs-protocol-name">{p.name}</span>
              <span className="docs-protocol-note">{t(p.noteKey)}</span>
            </div>
            <div className="docs-endpoint-line">
              <code className="docs-code">POST {baseUrl || '—'}{p.path}</code>
              <Button
                variant="outline"
                size="sm"
                onClick={() => baseUrl && copyText(`POST ${baseUrl}${p.path}`)}
                disabled={!baseUrl}
              >
                <Copy size={13} /> {t('复制')}
              </Button>
            </div>
            <div className="docs-auth-line">
              {t('鉴权方式')}：<code className="docs-code">{p.auth}</code>
            </div>
          </div>
        ))}
      </Card>

      <Card title={t('测试第一条 API 请求')}>
        <p className="docs-note">{t('在客户端填入对应协议的地址、自己的 API 密钥和模型 ID，发送一条短消息。模型列表可用于选模型，但收到回复才算完成第一次调用。')}</p>
        <p className="docs-note">{t('发送消息是一次正常的模型调用，可能产生费用；接入文档本身不会读取或复制密钥。')}{' '}<Link to="/logs">{t('查看用量日志')}</Link></p>
      </Card>

      {/* 模型列表 */}
      <Card
        title={t('模型列表')}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadModels()}
            disabled={loadingModels}
            style={{ gap: 6 }}
          >
            <RefreshCw size={13} className={loadingModels ? 'docs-spin' : undefined} /> {t('刷新')}
          </Button>
        }
      >
        <p className="docs-note">
          {t('这是当前账号的模型目录。客户端调用 GET /v1/models 时，需要带上要使用的 API 密钥。')}
        </p>
        <p className="docs-note">
          {t('使用具体密钥时，目录可能因模型限制和额度而变少；能查询模型列表不代表请求一定成功。')}
        </p>
        <p className="docs-note"><Link to="/pricing">{t('模型价格')}</Link></p>
        {loadingModels ? (
          <Loading text={t('加载模型列表')} />
        ) : modelError ? (
          <EmptyState
            message={modelError}
            action={<Button size="sm" onClick={() => void loadModels()}>{t('重试')}</Button>}
          />
        ) : models.length === 0 ? (
          <EmptyState message={t(admin
            ? '暂无可用模型。请检查渠道是否启用以及模型是否定价。'
            : '当前账号暂无可用模型。请联系管理员确认模型权限。')} />
        ) : (
          <>
            <div className="docs-model-count">{t('共 {{n}} 个模型', { n: models.length })}</div>
            <div className="docs-model-grid">
              {models.map((m) => (
                <div key={m.id} className="docs-model-item">
                  <span className="docs-model-name" title={m.id}>{m.id}</span>
                  {m.owned_by && <span className="docs-model-owner" title={m.owned_by}>{m.owned_by}</span>}
                  <Button
                    variant="outline"
                    size="sm"
                    title={t('复制模型 ID')}
                    onClick={() => copyText(m.id)}
                  >
                    <Copy size={13} />
                  </Button>
                </div>
              ))}
            </div>
          </>
        )}
      </Card>

      {/* 管理员视角：网关监听口径（gateway/settings 为 adminOnly，普通用户不拉） */}
      {admin && (
        <Card title={t('网关监听（仅管理员可见）')}>
          <p className="docs-note">
            {gwHost
              ? t('网关监听 {{host}}:{{port}}（本页 Base URL 按该地址展示；修改请到「系统设置 → 网关」）', { host: gwHost, port: gwPort ?? 8080 })
              : t('网关监听为通配地址（0.0.0.0 等），本页 Base URL 回退为当前站点 origin；监听地址在「系统设置 → 网关」维护。')}
          </p>
        </Card>
      )}

      {/* 鉴权脚注 */}
      <p className="docs-foot">
        {t('鉴权用「API 密钥」页里任一启用的 Key：请求带 ')}
        <code className="docs-code">{'Authorization: Bearer <key>'}</code>
        {t(' 或 ')}
        <code className="docs-code">{'x-api-key: <key>'}</code>
        {t('。请使用自己的有效 API 密钥；登录网页不等同于客户端鉴权。')}
      </p>
    </div>
  );
}

/**
 * 插件详情弹窗扩展管理面板（对齐 A2A plugins-pack-admin-panels.tsx）：
 * - Cline / Cline Free：Cline 伪装头覆盖表 (`GET/PUT /api/cline/headers`)
 * - ZCode / ZCode 国际版：验证码令牌池节奏 (`GET/PUT /api/zcode/captcha-pool`)
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '../../components/ui';
import {
  getClineHeaders,
  getZcodeCaptchaPool,
  putClineHeaders,
  putZcodeCaptchaPool,
  type ClineHeadersPayload,
  type ZcodeCaptchaPoolPayload,
} from '../../api/pluginExtras';

type HeaderRow = { key: string; value: string; isDefault: boolean };

function buildHeaderRows(data: ClineHeadersPayload): HeaderRow[] {
  const rows: HeaderRow[] = Object.entries(data.defaults).map(([key, value]) => ({
    key,
    value: key in data.overrides ? data.overrides[key] : value,
    isDefault: true,
  }));
  for (const [key, value] of Object.entries(data.overrides)) {
    if (!(key in data.defaults)) rows.push({ key, value, isDefault: false });
  }
  return rows;
}

export function ClineHeadersSection({ disabled }: { disabled?: boolean }): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [data, setData] = useState<ClineHeadersPayload>({ overrides: {}, defaults: {}, effective: {} });
  const [rows, setRows] = useState<HeaderRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const load = useCallback(() => {
    setState('loading');
    getClineHeaders().then(
      (res) => {
        setData(res);
        setRows(buildHeaderRows(res));
        setState('ready');
      },
      () => setState('error'),
    );
  }, []);

  useEffect(() => { load(); }, [load]);

  const busy = Boolean(disabled) || saving;

  const handleSave = (overrides: Record<string, string>) => {
    setSaving(true);
    setFeedback(null);
    putClineHeaders(overrides).then(
      (res) => {
        setData(res);
        setRows(buildHeaderRows(res));
        setFeedback({ tone: 'status', text: t('Cline 伪装头已保存') });
      },
      () => setFeedback({ tone: 'alert', text: t('保存 Cline 伪装头失败') }),
    ).finally(() => setSaving(false));
  };

  const collectOverrides = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const row of rows) {
      const key = row.key.trim();
      if (!key) continue;
      if (row.isDefault) {
        if (row.value !== (data.defaults[key] ?? '')) out[key] = row.value;
      } else if (row.value !== '') {
        out[key] = row.value;
      }
    }
    return out;
  };

  return (
    <section className="plugins-verify-box" aria-label={t('Cline 伪装头')}>
      <div className="plugins-extra-head">
        <div className="plugins-badges">
          <strong>{t('Cline 伪装头')}</strong>
          {state === 'ready' ? (
            <Badge tone={(data.matchedChannels ?? 0) > 0 ? 'success' : 'info'}>
              {(data.matchedChannels ?? 0) > 0
                ? t('已生效（{{count}} 个 Cline 渠道）', { count: data.matchedChannels ?? 0 })
                : t('已保存快照（当前无匹配 Cline 出站渠道）')}
            </Badge>
          ) : (
            <Badge tone={state === 'error' ? 'danger' : 'neutral'}>
              {state === 'error' ? t('不可用') : t('加载中…')}
            </Badge>
          )}
        </div>
        <Button size="xs" variant="ghost" disabled={busy} onClick={load}>{t('刷新')}</Button>
      </div>
      {state === 'ready' ? (
        <div className="plugins-extra-body">
          {rows.map((row, index) => (
            <div key={String(index)} className="plugins-header-row">
              <input
                type="text"
                className="plugins-search"
                value={row.key}
                readOnly={row.isDefault}
                disabled={busy}
                placeholder="X-Custom-Header"
                aria-label={t('请求头名称')}
                onChange={(e) => setRows((curr) => curr.map((r, i) => (i === index ? { ...r, key: e.target.value } : r)))}
              />
              <input
                type="text"
                className="plugins-search"
                value={row.value}
                disabled={busy}
                placeholder={row.isDefault ? t('值（留空 = 不发送）') : t('值')}
                aria-label={t('请求头值')}
                onChange={(e) => setRows((curr) => curr.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
              />
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (row.isDefault) {
                    setRows((curr) => curr.map((r, i) => (i === index ? { ...r, value: data.defaults[row.key] ?? '' } : r)));
                  } else {
                    setRows((curr) => curr.filter((_, i) => i !== index));
                  }
                }}
              >
                {row.isDefault ? t('还原') : t('删除')}
              </Button>
            </div>
          ))}
          <div className="plugins-badges">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => setRows((curr) => [...curr, { key: '', value: '', isDefault: false }])}
            >
              {t('添加自定义头')}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || Object.keys(data.overrides).length === 0}
              onClick={() => handleSave({})}
            >
              {t('恢复默认')}
            </Button>
            <Button size="xs" variant="primary" loading={saving} disabled={busy} onClick={() => handleSave(collectOverrides())}>
              {t('保存')}
            </Button>
          </div>
          {feedback && (
            <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: 0 }}>
              {feedback.text}
            </p>
          )}
        </div>
      ) : state === 'error' ? (
        <p className="form-hint" style={{ margin: 0 }}>{t('未能读取 Cline 伪装头设置，请稍后重试')}</p>
      ) : null}
    </section>
  );
}

export function ZCodeCaptchaPoolSection({ disabled }: { disabled?: boolean }): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [draft, setDraft] = useState<ZcodeCaptchaPoolPayload>({
    zcodeCaptchaPoolTarget: 3,
    zcodeCaptchaPoolPollMs: 2500,
    zcodeCaptchaPoolMaxPerRound: 1,
  });
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const load = useCallback(() => {
    setState('loading');
    getZcodeCaptchaPool().then(
      (res) => { setDraft(res); setState('ready'); },
      () => setState('error'),
    );
  }, []);

  useEffect(() => { load(); }, [load]);

  const busy = Boolean(disabled) || saving;

  const handleSave = () => {
    setSaving(true);
    setFeedback(null);
    putZcodeCaptchaPool(draft).then(
      (res) => {
        setDraft(res);
        setFeedback({ tone: 'status', text: t('验证码令牌池设置已保存') });
      },
      () => setFeedback({ tone: 'alert', text: t('保存验证码令牌池设置失败') }),
    ).finally(() => setSaving(false));
  };

  return (
    <section className="plugins-verify-box" aria-label={t('验证码令牌池')}>
      <div className="plugins-extra-head">
        <div className="plugins-badges">
          <strong>{t('验证码令牌池')}</strong>
          <Badge tone={state === 'ready' ? 'info' : state === 'error' ? 'danger' : 'neutral'}>
            {state === 'ready' ? t('已保存配置 · 未接入令牌池') : state === 'error' ? t('不可用') : t('加载中…')}
          </Badge>
        </div>
        <Button size="xs" variant="ghost" disabled={busy} onClick={load}>{t('刷新')}</Button>
      </div>
      {state === 'ready' ? (
        <div className="plugins-extra-body">
          <div className="plugins-setting-row">
            <label htmlFor="zcode-pool-target">{t('库存目标')}</label>
            <input
              id="zcode-pool-target"
              type="number"
              min={1}
              max={10}
              className="plugins-num-input"
              disabled={busy}
              value={draft.zcodeCaptchaPoolTarget}
              onChange={(e) => setDraft((d) => ({ ...d, zcodeCaptchaPoolTarget: Number(e.target.value) }))}
            />
          </div>
          <div className="plugins-setting-row">
            <label htmlFor="zcode-pool-poll">{t('轮询间隔（毫秒）')}</label>
            <input
              id="zcode-pool-poll"
              type="number"
              min={500}
              max={60000}
              step={100}
              className="plugins-num-input"
              disabled={busy}
              value={draft.zcodeCaptchaPoolPollMs}
              onChange={(e) => setDraft((d) => ({ ...d, zcodeCaptchaPoolPollMs: Number(e.target.value) }))}
            />
          </div>
          <div className="plugins-setting-row">
            <label htmlFor="zcode-pool-max">{t('单轮铸造上限')}</label>
            <input
              id="zcode-pool-max"
              type="number"
              min={1}
              max={5}
              className="plugins-num-input"
              disabled={busy}
              value={draft.zcodeCaptchaPoolMaxPerRound}
              onChange={(e) => setDraft((d) => ({ ...d, zcodeCaptchaPoolMaxPerRound: Number(e.target.value) }))}
            />
          </div>
          <p className="form-hint" style={{ margin: 0 }}>
            {t('验证码库存节奏偏好（默认 3 个，可填 1–10）仅保存到本地配置；当前网关未接入 ZCode 令牌铸造池，不会自动生成或铸造令牌。')}
          </p>
          <div className="plugins-badges">
            <Button size="xs" variant="primary" loading={saving} disabled={busy} onClick={handleSave}>
              {t('保存')}
            </Button>
          </div>
          {feedback && (
            <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: 0 }}>
              {feedback.text}
            </p>
          )}
        </div>
      ) : state === 'error' ? (
        <p className="form-hint" style={{ margin: 0 }}>{t('未能读取验证码令牌池设置，请稍后重试')}</p>
      ) : null}
    </section>
  );
}

export function PluginPackExtras({
  pluginId,
  providerIds,
  disabled,
}: {
  pluginId: string;
  providerIds?: readonly string[];
  disabled?: boolean;
}): JSX.Element | null {
  const idSet = new Set([pluginId, ...(providerIds ?? [])].map((s) => s.toLowerCase()));
  const showZCode = idSet.has('zcode') || idSet.has('zcode-intl') || [...idSet].some((k) => k.includes('zcode'));
  const showCline = idSet.has('cline') || idSet.has('cline-free') || [...idSet].some((k) => k.includes('cline'));
  if (!showZCode && !showCline) return null;
  return (
    <div className="plugins-extra-stack">
      {showZCode && <ZCodeCaptchaPoolSection disabled={disabled} />}
      {showCline && <ClineHeadersSection disabled={disabled} />}
    </div>
  );
}

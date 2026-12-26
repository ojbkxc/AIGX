import { copyText } from '../lib/clipboard';
import { recordedLogQuota } from '../lib/log-charge-display';
import { REQUEST_FLAG_NOTE, hasPurgeObservation, purgeObservationLabel } from '../lib/request-log-status';
import { lazy, Suspense, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { RequestLogItem, AuditLogItem } from '../pages/Logs';
import { fmtSpeed, genSpeed, requestSourceLabel } from '../pages/Logs';
import { parseRequestId } from '../lib/request-id';
import { loggedChannelAttribution } from '../lib/request-log-channel';
import { Drawer, Tabs } from './ui';
import PagedText from './ui/PagedText';
import { fmtCost, fmtTokenExact, formatDateTime } from '../lib/format';

const RouteReplayView = lazy(() => import('./RouteReplay').then((m) => ({ default: m.RouteReplayView })));

/** 详情弹窗的视图分档：概览 / 对话 / 路由 / 原始报文 */
type DetailTab = 'overview' | 'conversation' | 'route' | 'raw';

/**
 * 请求耗时阶段拆解（对齐 Agent2API `request-timing-waterfall.tsx`）：
 * 首字等待（TTFB）+ 吐字生成两段进度条；非流式/无首字拆分时给整包或仅总耗时形态；
 * 失败请求给失败段。纯前端用已有 latency_ms / first_response_ms 现算，零新增请求。
 */
export function RequestTimingWaterfall({ latencyMs, firstResponseMs, failed, cacheHit }: {
  latencyMs?: number;
  firstResponseMs?: number;
  failed: boolean;
  cacheHit?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const totalMs = Math.max(0, Number(latencyMs) || 0);
  const firstMs = Math.max(0, Number(firstResponseMs) || 0);
  const hasSplit = !failed && totalMs > 0 && firstMs > 0 && firstMs <= totalMs;
  const ttftPct = hasSplit ? Math.min(96, Math.max(4, Math.round((firstMs / totalMs) * 100))) : 0;
  const genMs = hasSplit ? Math.max(0, totalMs - firstMs) : 0;
  const genPct = hasSplit ? Math.max(0, 100 - ttftPct) : 0;

  const fmtMs = (ms: number): string => {
    const rounded = Math.max(0, Math.round(ms));
    return rounded < 1000 ? `${rounded}ms` : `${(rounded / 1000).toFixed(2)}s`;
  };

  return (
    <div className="log-wf" data-testid="request-timing-waterfall">
      <div className="log-wf-head">
        <span className="log-wf-title">{t('请求耗时阶段拆解')}</span>
        <span className="log-wf-total">{t('总计 {{time}}', { time: fmtMs(totalMs) })}</span>
      </div>
      {failed ? (
        <>
          <div className="log-wf-track"><div className="log-wf-seg is-fail" style={{ width: '100%' }} /></div>
          <div className="log-wf-legend"><span>{t('请求中止于 {{time}}', { time: fmtMs(totalMs) })}</span></div>
        </>
      ) : hasSplit ? (
        <>
          <div className="log-wf-track">
            <div className="log-wf-seg is-ttft" style={{ width: `${ttftPct}%` }} />
            {genPct > 0 ? <div className="log-wf-seg is-gen" style={{ width: `${genPct}%` }} /> : null}
          </div>
          <div className="log-wf-legend">
            <span className="log-wf-item"><span className="log-wf-dot is-ttft" />{t('首字等待 {{time}}（{{pct}}%）', { time: fmtMs(firstMs), pct: ttftPct })}</span>
            <span className="log-wf-item"><span className="log-wf-dot is-gen" />{t('吐字生成 {{time}}（{{pct}}%）', { time: fmtMs(genMs), pct: genPct })}</span>
          </div>
        </>
      ) : cacheHit ? (
        <>
          <div className="log-wf-track"><div className="log-wf-seg is-sync" style={{ width: '100%' }} /></div>
          <div className="log-wf-legend"><span>{t('缓存命中，未回源上游（整包一次返回）')}</span></div>
        </>
      ) : totalMs > 0 ? (
        <>
          <div className="log-wf-track"><div className="log-wf-seg is-sync" style={{ width: '100%' }} /></div>
          <div className="log-wf-legend"><span>{t('整包等待与一次返回（无首字拆分记录）')}</span></div>
        </>
      ) : (
        <div className="log-wf-legend"><span>{t('未记录耗时')}</span></div>
      )}
    </div>
  );
}

/** 触发浏览器下载原始报文 */
function downloadText(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 请求日志详情弹窗：全字段结构化展示（参照 new-api DetailsDialog） */
export function RequestLogDetail({ log, admin, onClose }: {
  log: RequestLogItem;
  admin: boolean;
  onClose: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [tab, setTab] = useState<DetailTab>('overview');

  const src = requestSourceLabel(log, admin, t);
  const requestId = parseRequestId(log.request_id);
  const [copied, setCopied] = useState<{ requestId: string; ok: boolean } | null>(null);
  const visibleModel = log.origin_model || log.model;
  const pricePath = !admin && visibleModel?.trim()
    ? `/pricing?model=${encodeURIComponent(visibleModel)}`
    : null;
  async function copyRequestId() {
    if (admin || !requestId) return;
    try {
      setCopied({ requestId, ok: await copyText(requestId) });
    } catch {
      setCopied({ requestId, ok: false });
    }
  }
  const replayPath = admin && requestId
    ? '/routing?' + new URLSearchParams({ request: requestId }).toString()
    : null;
  const speed = fmtSpeed(genSpeed(log.latency_ms, log.first_response_ms, log.output_tokens));
  const chargeUnconfirmed = log.station_charge_unconfirmed === true;
  const recordedCost = !chargeUnconfirmed && Number.isFinite(log.cost) ? log.cost : undefined;
  const quotaCost = recordedLogQuota(log.cost, log.station_charge_unconfirmed, lang, t);
  const yuanCost = fmtCost(recordedCost, lang);
  const procurementCost = log.channel_cost_known === true && typeof log.channel_cost === 'number'
    && Number.isFinite(log.channel_cost) ? log.channel_cost : undefined;
  const procurementEstimate = (quota: number | undefined): string => {
    if (quota === undefined) return '—';
    const money = fmtCost(quota, lang);
    const amount = money === '—' ? t('{{n}} 额度', { n: quota.toLocaleString(lang) }) : money;
    return `${amount} · ${t('估算')}`;
  };
  const { kind: channelKind, channel } = loggedChannelAttribution(log);
  const channelState = channelKind === 'cache' ? t('缓存响应，未记录本次最终渠道')
    : channelKind === 'failed_attempt' ? t('最后记录的失败尝试')
      : channelKind === 'attempted' ? t('已记录尝试，最终渠道未确认')
        : channelKind === 'unconfirmed' ? t('最终渠道未确认') : null;
  const identityRow = {
    label: requestId ? t('请求 ID') : t('日志 ID'), value: requestId ?? String(log.id), mono: true,
  };
  // Customer receipts show the recorded quota, not a conversion using today's rate.
  // No funding source is recorded for a request; do not infer one from the amount.
  const usageRows = [
    { label: t('输入 Tokens'), value: fmtTokenExact(log.input_tokens, lang) },
    { label: t('输出 Tokens'), value: fmtTokenExact(log.output_tokens, lang) },
    ...(log.cache_hit === true ? [{ label: t('请求缓存'), value: t('已命中') }] : []),
    { label: t('费用（日志记录）'), value: !admin || yuanCost === '—' ? quotaCost : `${quotaCost} · ${yuanCost}` },
  ];
  const rows: Array<{ label: string; value: string; mono?: boolean }> = [
    ...(admin ? [identityRow] : []),
    { label: t('时间'), value: log.created_at ? formatDateTime(log.created_at, lang) : '—' },
    ...(admin ? [{ label: t('用户'), value: log.user_email || log.user_id || '—' }] : []),
    ...(admin && src ? [{ label: t('来源'), value: src }] : []),
    // 非 admin 下 `log.model` 已是后端重写后的「请求侧模型名」（上游实际模型
    // 已剥离），故标签用「模型」而不再写「模型（映射后）」，避免误导。
    { label: admin ? t('模型（映射后）') : t('模型'), value: (admin ? log.model : visibleModel) || '—', mono: true },
    ...(admin ? [{ label: t('原始模型名'), value: log.origin_model || '—', mono: true }] : []),
    { label: t('客户端'), value: log.client_name ? `${log.client_name}${log.client_version ? ` ${log.client_version}` : ''}` : '—' },
    ...(admin ? [{
      label: t('供应商'),
      value: (() => {
        const where = [channel?.name, channel?.id ? `#${channel.id}` : ''].filter(Boolean).join(' ');
        return channel?.provider ? (where ? `${channel.provider} (${where})` : channel.provider) : where || '—';
      })(),
    }] : []),
    ...(admin && channelState ? [{ label: t('渠道记录状态'), value: channelState }] : []),
    ...(admin ? usageRows : []),
    ...(admin ? [
      { label: t('供应商成本'), value: procurementEstimate(procurementCost) },
      { label: t('利润'), value: procurementEstimate(procurementCost !== undefined && recordedCost !== undefined ? recordedCost - procurementCost : undefined) },
    ] : []),
    { label: t('总耗时'), value: log.latency_ms != null ? `${log.latency_ms} ms` : '—' },
    { label: t('首字节延迟'), value: log.first_response_ms != null ? `${log.first_response_ms} ms` : '—' },
    ...(speed ? [{ label: t('估算生成速度'), value: `${speed} tok/s` }] : []),
    // 尝试次数（后端 RequestLog.attempts，缺省 1）：与列表的「尝试次数」列同源。
    // 逐次明细（attempt_details）含上游渠道名与真实模型名，对普通用户未脱敏，
    // 这里只给计数，明细留在管理员的「路由回放」Tab 里看。
    { label: t('尝试次数'), value: t('{{n}} 次', { n: log.attempts ?? 1 }) },
    { label: t('状态码'), value: String(log.status_code ?? '—') },
    // 破甲控制台使用标记（后端仅对管理员下发，普通用户已剥离）
    ...(admin && hasPurgeObservation(log) ? [{ label: t('破甲控制台'), value: `${t(purgeObservationLabel(log.purge_applied, log.purge_evaluated))} · ${t(REQUEST_FLAG_NOTE)}` }] : []),
    ...(admin && log.purge_preset_id ? [{
      label: t('命中的预设'),
      value: `${log.purge_preset_id}${log.purge_match_kind ? ` (${log.purge_match_kind})` : ''}`,
      mono: true,
    }] : []),
    ...(admin && log.purge_structured_appended === true ? [{ label: t('结构化后缀'), value: t('已追加') }] : []),
    ...(admin && log.purge_skill_hits?.length ? [{
      label: t('技能命中'),
      value: log.purge_skill_hits.map((hit) => `${hit.name}${hit.keyword ? ` (${hit.keyword})` : ''}`).join('、'),
    }] : []),
    ...(admin && log.key_id && !src ? [{ label: 'API Key ID', value: log.key_id, mono: true }] : []),
    ...(admin && log.ip ? [{ label: 'IP', value: log.ip, mono: true }] : []),
  ];

  // 分档可见性：后三档都是 admin 专属数据（后端对普通用户已剥离），
  // 没有数据就不给空 Tab，避免用户点进去看到一片空白。
  const hasConv = admin && !!log.conversation && (log.conversation?.messages.length ?? 0) > 0;
  const hasRoute =
    admin &&
    !!(log.candidate_channels?.length || log.filtered_channels?.length || log.selected_channel || log.attempt_details?.length);
  const hasRaw = admin && !!log.debug;

  const tabs: Array<{ key: DetailTab; label: string }> = [
    { key: 'overview', label: t('概览') },
    ...(hasConv ? [{ key: 'conversation' as DetailTab, label: t('对话内容') }] : []),
    ...(hasRoute ? [{ key: 'route' as DetailTab, label: t('路由回放') }] : []),
    ...(hasRaw ? [{ key: 'raw' as DetailTab, label: t('原始报文') }] : []),
  ];
  // 数据在弹窗打开后不会再被替换；但切档越界（例如从带报文的条目换到
  // 不带的条目）会留下一个不存在的 key，这里回落到概览。
  const active = tabs.some((x) => x.key === tab) ? tab : 'overview';

  return (
    <LogDetailShell title={t('请求日志详情')} onClose={onClose}>
      {tabs.length > 1 && (
        <Tabs<DetailTab>
          className="log-detail-tabs"
          ariaLabel={t('请求日志详情')}
          items={tabs}
          active={active}
          onChange={setTab}
        />
      )}

      {active === 'overview' && (
        <>
          {!admin && (
            <section className="log-customer-usage" aria-label={t('单笔用量与费用')}>
              <h3>{t('单笔用量与费用')}</h3>
              <div className="log-detail-grid">
                {[identityRow, ...usageRows].map((r) => (
                  <div key={r.label} className="log-detail-row">
                    <span className="log-detail-label">{r.label}</span>
                    <span className={`log-detail-value ${'mono' in r && r.mono ? 'log-detail-mono' : ''}`}>{r.value}</span>
                  </div>
                ))}
              </div>
              {(requestId || pricePath) && (
                <div className="log-customer-actions">
                  {requestId && (
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => void copyRequestId()}>
                      {t('复制请求编号')}
                    </button>
                  )}
                  {pricePath && <Link to={pricePath} className="btn btn-outline btn-sm">{t('查看当前模型价格（非本笔扣费）')}</Link>}
                  {requestId && copied?.requestId === requestId && (
                    <span className="log-customer-copy-feedback" role="status">
                      {copied.ok ? t('已复制到剪贴板') : t('复制失败，请手动选择后复制')}
                    </span>
                  )}
                </div>
              )}
            </section>
          )}
          <div className="log-detail-grid">
            {rows.map((r) => (
              <div key={r.label} className="log-detail-row">
                <span className="log-detail-label">{r.label}</span>
                <span className={`log-detail-value ${r.mono ? 'log-detail-mono' : ''}`}>{r.value}</span>
              </div>
            ))}
          </div>
          <RequestTimingWaterfall
            latencyMs={log.latency_ms}
            firstResponseMs={log.first_response_ms}
            failed={log.outcome === 'error' || (!log.outcome && Number(log.status_code) >= 400)}
            cacheHit={log.cache_hit}
          />
          {replayPath && <Link className="btn btn-outline log-detail-replay-link" to={replayPath}>{t('查看完整路由回放')}</Link>}
          {log.error_msg && !(log.cache_hit === true && log.error_msg === 'cache_hit') && (
            <div className="log-detail-error">
              <div className="log-detail-label">{t('错误信息')}</div>
              <pre className="log-detail-pre">{log.error_msg}</pre>
            </div>
          )}
        </>
      )}

      {/* 对话浏览：管理员点开日志就能看到这轮对话说了什么，
          无需去系统设置开调试模式。普通用户拿不到该字段（后端已剥离）。 */}
      {active === 'conversation' && hasConv && log.conversation && (
        <div className="log-detail-conv">
          <div className="log-detail-label">
            {t('对话内容')}
            {log.conversation.system_prompt_chars ? (
              <span className="log-detail-conv-meta">
                {t('（系统提示 {{n}} 字，未展示）', { n: log.conversation.system_prompt_chars })}
              </span>
            ) : null}
          </div>
          {log.conversation.truncated_history && (
            <div className="log-detail-conv-note">{t('较早的消息已省略（仅保留最近 20 条）')}</div>
          )}
          <div className="log-detail-conv-list">
            {log.conversation.messages.map((m, i) => (
              <div key={i} className={`log-msg log-msg-${m.role}`}>
                <div className="log-msg-role">{m.role}</div>
                <div className="log-msg-text">{m.text}</div>
                {m.truncated && <div className="log-msg-trunc">{t('（已截断）')}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 路由回放：管理员可看到这次请求的调度决策 —— 候选渠道、谁被过滤及
          原因、最终选中谁。普通用户拿不到这些字段（后端已剥离）。 */}
      {active === 'route' && hasRoute && (
        <div className="log-detail-route">
          <div className="log-detail-label">{t('路由回放')}</div>
          {log.candidate_channels && log.candidate_channels.length > 0 && (
            <div className="log-detail-route-row">
              <span className="log-detail-route-key">{t('候选（{{n}}）', { n: log.candidate_channels.length })}</span>
              <span className="log-detail-route-chips">
                {log.candidate_channels.map((c) => (
                  <span key={c} className={`log-detail-chip ${channelKind === 'final' && c === channel?.id ? 'log-detail-chip-on' : ''}`}>{c}</span>
                ))}
              </span>
            </div>
          )}
          {channelKind === 'final' && channel?.id && (
            <div className="log-detail-route-row">
              <span className="log-detail-route-key">{t('选中')}</span>
              <span className="log-detail-route-chips">
                <span className="log-detail-chip log-detail-chip-on">{channel.id}</span>
              </span>
            </div>
          )}
          {log.filtered_channels && log.filtered_channels.length > 0 && (
            <div className="log-detail-route-row">
              <span className="log-detail-route-key">{t('被过滤（{{n}}）', { n: log.filtered_channels.length })}</span>
              <div className="log-detail-route-filtered">
                {log.filtered_channels.map((f) => (
                  <div key={f.channel_id} className="log-detail-route-filtered-item">
                    <code>{f.channel_id}</code>
                    <span className="log-detail-route-reason">{f.reason}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {/* 逐账号跳过明细（#26 有界形状：按渠道分组折叠；旧日志无字段不渲染。
              rr-askip-* 样式随 RouteReplay.css 全局加载，两处共用同一形状） */}
          {(log.account_skips?.length ?? 0) > 0 && (
            <div className="log-detail-route-row">
              <span className="log-detail-route-key">
                {t('逐账号跳过（{{n}} 供应商）', { n: log.account_skips?.length ?? 0 })}
              </span>
              <div className="rr-askips">
                {(log.account_skips ?? []).map((g) => (
                  <details key={g.channel_id} className="rr-askip-group">
                    <summary>
                      <code>{g.channel_id}</code>
                      <span className="rr-badge rr-badge-mute">{t('{{n}} 个账号', { n: g.skipped.length })}</span>
                      {(g.truncated ?? 0) > 0 && (
                        <span className="rr-badge rr-badge-bad">{t('还有 {{n}} 条未记录', { n: g.truncated ?? 0 })}</span>
                      )}
                    </summary>
                    <div className="rr-askip-rows">
                      {g.skipped.map((r, i) => (
                        <div key={`${r.account_id}-${i}`} className="rr-blocked-item">
                          <b>{r.account_name || r.account_id}</b>
                          <p>{r.reason || ''}</p>
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            </div>
          )}
          {/* 完整回放视图：请求当时的候选有序表/跳过原因/执行时间线/配置快照
              （GET /api/routing/replay/{request_id}，be-fix #12-B）。挂载在 Tab
              激活分支内 = 打开详情不拉数据，切到本 Tab 才单次拉取（无轮询）；
              端点 404 / 无快照时组件内部空态降级，上方基础字段始终可见。 */}
          <Suspense fallback={null}>
            <RouteReplayView requestId={requestId ?? log.id} />
          </Suspense>
        </div>
      )}

      {active === 'raw' && hasRaw && log.debug && (
        <div className="log-detail-debug">
          <div className="log-customer-actions" style={{ marginBottom: 8 }}>
            {log.debug.request_body && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => downloadText(log.debug?.request_body || '', `request-${log.id}.json`)}>
                {t('导出请求体')}
              </button>
            )}
            {log.debug.response_body && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => downloadText(log.debug?.response_body || '', `response-${log.id}.txt`)}>
                {t('导出响应体')}
              </button>
            )}
          </div>
          {log.debug.upstream_url && (
            <div className="log-detail-debug-block">
              <div className="log-detail-label">{t('上游端点')}</div>
              <PagedText text={log.debug.upstream_url} ariaLabel={t('上游端点')} preClassName="log-detail-pre" />
            </div>
          )}
          {log.debug.request_body && (
            <div className="log-detail-debug-block">
              <div className="log-detail-label">{t('请求体')}</div>
              <PagedText text={log.debug.request_body} ariaLabel={t('请求体')} preClassName="log-detail-pre" />
            </div>
          )}
          {log.debug.response_body && (
            <div className="log-detail-debug-block">
              <div className="log-detail-label">{t('响应体')}</div>
              <PagedText text={log.debug.response_body} ariaLabel={t('响应体')} preClassName="log-detail-pre" />
            </div>
          )}
        </div>
      )}
    </LogDetailShell>
  );
}

/** 审计日志详情弹窗：操作上下文 + 逐字段 before/after diff */
export function AuditLogDetail({ log, onClose }: {
  log: AuditLogItem;
  onClose: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();

  const parse = (s: string | undefined): Record<string, unknown> | null => {
    if (!s) return null;
    try { return JSON.parse(s) as Record<string, unknown>; } catch { return null; }
  };
  const before = parse(log.before);
  const after = parse(log.after);

  type ChangeKind = 'added' | 'removed' | 'modified';
  const changes: Array<{ key: string; kind: ChangeKind; before: string; after: string }> = [];
  const unchanged: Array<{ key: string; value: string }> = [];

  const fmt = (v: unknown): string => {
    if (v === undefined) return '—';
    if (typeof v === 'string') return v;
    return JSON.stringify(v);
  };

  if (before && after) {
    // 双快照：逐字段归类为 新增 / 删除 / 修改 / 未变
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const b = before[k], a = after[k];
      if (JSON.stringify(b) === JSON.stringify(a)) {
        unchanged.push({ key: k, value: fmt(b) });
      } else if (b === undefined) {
        changes.push({ key: k, kind: 'added', before: '', after: fmt(a) });
      } else if (a === undefined) {
        changes.push({ key: k, kind: 'removed', before: fmt(b), after: '' });
      } else {
        changes.push({ key: k, kind: 'modified', before: fmt(b), after: fmt(a) });
      }
    }
  }

  return (
    <LogDetailShell title={t('审计日志详情')} onClose={onClose}>
      <div className="log-detail-grid">
        <div className="log-detail-row"><span className="log-detail-label">{t('时间')}</span><span className="log-detail-value">{log.created_at ? formatDateTime(log.created_at, i18n.language) : '—'}</span></div>
        <div className="log-detail-row"><span className="log-detail-label">{t('管理员')}</span><span className="log-detail-value">{log.admin_email || log.admin_id || '—'}</span></div>
        <div className="log-detail-row"><span className="log-detail-label">{t('操作')}</span><span className="log-detail-value"><code style={{ background: 'var(--card-bg)', padding: '2px 6px', borderRadius: 4 }}>{log.action}</code></span></div>
        <div className="log-detail-row"><span className="log-detail-label">{t('目标')}</span><span className="log-detail-value log-detail-mono">{log.target || '—'}</span></div>
      </div>
      {changes.length > 0 && (
        <div className="log-detail-changes">
          <div className="log-detail-label">{t('变更内容')}（{changes.length}）</div>
          <div className="log-detail-change-rows">
            {changes.map((c) => (
              <div key={c.key} className={`log-detail-change-row log-detail-change-${c.kind}`}>
                <div className="log-detail-change-row-head">
                  <span className="log-detail-change-badge">{c.key}</span>
                  <span className={`log-detail-change-kind log-detail-kind-${c.kind}`}>
                    {c.kind === 'added' ? t('新增') : c.kind === 'removed' ? t('已删除') : t('修改')}
                  </span>
                </div>
                {c.kind !== 'added' && (
                  <div className="log-detail-change-line log-detail-line-old">- {c.before || '—'}</div>
                )}
                {c.kind !== 'removed' && (
                  <div className="log-detail-change-line log-detail-line-new">+ {c.after || '—'}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {unchanged.length > 0 && (
        <div className="log-detail-unchanged">
          <details>
            <summary>{t('未变更字段')}（{unchanged.length}）</summary>
            <div className="log-detail-grid">
              {unchanged.map((f) => (
                <div key={f.key} className="log-detail-row">
                  <span className="log-detail-label">{f.key}</span>
                  <span className="log-detail-value log-detail-mono">{f.value}</span>
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
      {(!before || !after) && (log.before || log.after) && (
        <div className="log-detail-diff">
          {log.before && (
            <div className="log-detail-diff-col">
              <div className="log-detail-label">{t('变更前')}</div>
              <PagedText text={log.before} ariaLabel={t('变更前')} preClassName="log-detail-pre" />
            </div>
          )}
          {log.after && (
            <div className="log-detail-diff-col">
              <div className="log-detail-label">{t('变更后')}</div>
              <PagedText text={log.after} ariaLabel={t('变更后')} preClassName="log-detail-pre" />
            </div>
          )}
        </div>
      )}
    </LogDetailShell>
  );
}

/** 弹窗外壳：右侧 Drawer（复用 ui Drawer 原语的 Esc 栈 / 焦点圈定 / 滚动锁）。 */
function LogDetailShell({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <Drawer open onClose={onClose} title={title} size="lg">
      <div className="log-detail-modal">{children}</div>
    </Drawer>
  );
}

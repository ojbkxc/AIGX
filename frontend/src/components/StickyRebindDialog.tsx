/**
 * StickyRebindDialog — 会话粘滞「强制改绑」（对照 Agent2API v3.7.4
 * `routing-sticky.tsx` 的 `StickyRebindDialog` + 后端 `routing_workspace::
 * {get_sticky_candidates, rebind_sticky}`）。
 *
 * 用途：某会话被粘在 A 渠道，A 出问题（限流 / 质量差）时，把该会话的绑定直接
 * 切到**同一网关 Key 权限内、支持原请求模型**的另一个渠道；新渠道侧上游上下文
 * 缓存会重新建立。
 *
 * ── 与 A2A 的字段映射（AIGX 用渠道而非账号池，见 routing_sticky_rebind.rs）──
 * | A2A                    | AIGX（本项目后端）                                  |
 * |------------------------|----------------------------------------------------|
 * | candidate.accountName  | `channelName`（渠道名）                            |
 * | candidate.providerLabel| `providerLabel`（协议族中文名）                    |
 * | candidate.viaMapping   | 插件候选 `source=plugin_account` + `modelId` 映射  |
 * | candidate.state        | `evaluate_channel` 的可用态（usable/cooldown/…）   |
 * | apiKeyName / keyStatus | `tenant.apiKeyName` / `tenant.status`             |
 * | candidatesResponse 无 groupName | AIGX 粘滞键 = (会话, 模型)，不带组名     |
 *
 * ── 数据与校验（不伪造成功）──
 * - 列表：`GET /api/routing/sticky/candidates?id=<session␟model>`；
 * - 改绑：`POST /api/routing/sticky/rebind {id, candidateId, expectedVersion}`
 *   —— 版本取候选列表回执的 `version`（每次写入/改绑都换新版本），冲突 409。
 *
 * 三层降级：候选列表失败 → 错误 + 重试；空候选 → 明确空态；不可选条目 → 禁用 + 原因。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type {
  RouteStickyEntry,
  StickyCandidate,
  StickyCandidatesResponse,
} from '../types/routing-replay';
import { useToast } from './Toast';
import { Badge, Button, EmptyState, Loading, Modal } from './ui';
import './StickyRebindDialog.css';

type Tone = 'info' | 'success' | 'warning' | 'neutral' | 'danger';

/** 候选状态 → 徽标（缺省「未知状态」按中性，不编造语义）。 */
function candidateBadge(
  item: StickyCandidate,
  t: (key: string) => string,
): { tone: Tone; label: string } {
  if (item.current) return { tone: 'info', label: t('当前绑定') };
  switch (item.state) {
    case 'usable':
      return { tone: 'success', label: t('可用') };
    case 'cooldown':
      return { tone: 'warning', label: t('冷却中') };
    case 'breaker-open':
      return { tone: 'warning', label: t('断路器已打开') };
    case 'disabled':
      return { tone: 'neutral', label: t('已停用') };
    case 'provider-not-allowed':
      return { tone: 'neutral', label: t('提供商不在白名单') };
    case 'model-unavailable':
      return { tone: 'danger', label: t('不支持该模型') };
    default:
      return { tone: 'neutral', label: item.state || t('状态未记录') };
  }
}

/** 候选列表不可改绑时的统一提示行（按租户状态给原因；后端 notice 优先）。 */
function rebindNotice(data: StickyCandidatesResponse | null, t: (key: string) => string): string {
  if (!data) return '';
  if (data.notice) return data.notice;
  switch (data.tenant?.status) {
    case 'missing':
      return t('原请求使用的网关 Key 已删除，无法改绑。');
    case 'disabled':
      return t('原请求使用的网关 Key 已停用或过期，无法改绑。');
    case 'unverified':
      return t('该会话未记录原请求租户，无法校验改绑资格。');
    default:
      return '';
  }
}

export interface StickyRebindDialogProps {
  /** 列表行的原样 id：`session\u{1f}model` */
  entry: RouteStickyEntry;
  /** 改绑成功后回调（调用方负责刷新列表与工作台） */
  onRebound(): Promise<void> | void;
  onClose(): void;
}

export function StickyRebindDialog({ entry, onRebound, onClose }: StickyRebindDialogProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [data, setData] = useState<StickyCandidatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [collapsedProviders, setCollapsedProviders] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');

  const loadCandidates = useCallback(async (options: { clearError?: boolean } = {}): Promise<void> => {
    setLoading(true);
    // 首拉 / 手动重试时清空错误；改绑失败后的自动重拉不清 —— 否则「版本冲突」
    // 提示会被重拉瞬间冲掉，管理员看不到为什么没改成。
    if (options.clearError) setError('');
    try {
      const res = await api.getRouteStickyCandidates(entry.id);
      const next = res?.data ?? null;
      if (!next || !Array.isArray(next.candidates)) throw new Error(t('候选接口返回了不完整的数据'));
      setData(next);
      setSelectedId((current) =>
        current && next.candidates.some((item) => item.candidateId === current && item.selectable && !item.current)
          ? current
          : '',
      );
    } catch (err) {
      setData(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    // 依赖只取 entry.id：`t` 每次渲染都是新引用，把拉取重跑一遍会把失败重试
    // 变成「永远卡在第二次请求」，也会让错误提示一闪而过。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.id]);

  useEffect(() => {
    void loadCandidates({ clearError: true });
  }, [loadCandidates]);

  const filtered = useMemo(() => {
    const all = data?.candidates ?? [];
    const query = search.trim().toLowerCase();
    if (!query) return all;
    return all.filter((item) =>
      `${item.providerLabel} ${item.provider} ${item.channelName} ${item.reason} ${item.modelId ?? ''}`
        .toLowerCase()
        .includes(query),
    );
  }, [data, search]);

  /** 按提供商分组（A2A 同口径：provider 分组，组头给「可选 / 总数」）。 */
  const groups = useMemo(() => {
    const map = new Map<string, { provider: string; providerLabel: string; items: StickyCandidate[] }>();
    for (const item of filtered) {
      const existing = map.get(item.provider);
      if (existing) existing.items.push(item);
      else map.set(item.provider, { provider: item.provider, providerLabel: item.providerLabel, items: [item] });
    }
    return Array.from(map.values());
  }, [filtered]);

  const hasSearch = Boolean(search.trim());
  const allCollapsed = groups.length > 0 && groups.every((group) => Boolean(collapsedProviders[group.provider]));
  const toggleAllGroups = (): void => {
    setCollapsedProviders((prev) => {
      const next = { ...prev };
      for (const group of groups) {
        if (allCollapsed) delete next[group.provider];
        else next[group.provider] = true;
      }
      return next;
    });
  };

  const notice = rebindNotice(data, t);
  const selected = (data?.candidates ?? []).find((item) => item.candidateId === selectedId);
  const canConfirm = Boolean(
    !loading && !submitting && selected && selected.selectable && !selected.current && !notice && data?.version != null,
  );

  const submit = async (): Promise<void> => {
    if (!canConfirm || !selected || !data) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await api.rebindRouteSticky({
        id: entry.id,
        candidateId: selected.candidateId,
        expectedVersion: data.version,
      });
      const result = res?.data;
      if (!result) throw new Error(t('改绑接口返回了不完整的数据'));
      addToast(
        t('已改绑到 {{provider}} · {{channel}}', {
          provider: result.providerLabel || result.provider,
          channel: result.channelName,
        }),
      );
      await onRebound();
    } catch (err) {
      // 改绑失败必须**保持可见**（版本冲突要人工重读后再决定），不能被随后的重拉冲掉。
      setError(err instanceof Error ? err.message : String(err));
      // 版本冲突（409）/ 已过期（404）时，重新拉一遍候选，让管理员看到最新版本再决定。
      void loadCandidates();
    } finally {
      setSubmitting(false);
    }
  };

  const base = t('默认 Key');
  const keyName = data?.tenant?.apiKeyName?.trim() || base;
  const keyId = data?.tenant?.apiKeyId ?? null;
  /** 条目 id = `session\u{1f}model`：无分隔符时整串当会话标识（model 空 → 标题只写会话） */
  const sep = entry.id.indexOf('\u001f');
  const model = data?.model || (sep >= 0 ? entry.id.slice(sep + 1) : '');

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={model ? `${t('强制改绑会话粘滞')} · ${model}` : t('强制改绑会话粘滞')}
      disabledClose={submitting}
      footer={
        <>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button variant="primary" disabled={!canConfirm} onClick={() => void submit()} data-testid="sticky-rebind-confirm">
            {submitting ? t('正在改绑…') : t('确认改绑')}
          </Button>
        </>
      }
    >
      <div className="sr-rebind">
        <div className="sr-rebind-summary">
          <div className="sr-rebind-meta">
            <span>{t('原请求模型')}</span>
            <b>{model || t('未记录')}</b>
          </div>
          <div className="sr-rebind-meta">
            <span>{t('当前绑定')}</span>
            <b>{entry.channel_name || (entry.channel_id ? `#${entry.channel_id}` : t('未记录'))}</b>
          </div>
          <div className="sr-rebind-meta">
            <span>{t('网关 Key')}</span>
            <Badge tone="neutral">{keyName}</Badge>
            {data?.tenant?.status === 'disabled' ? <Badge tone="warning">{t('已停用')}</Badge> : null}
            {data?.tenant?.status === 'missing' ? <Badge tone="danger">{t('已删除')}</Badge> : null}
            {keyId && keyId !== keyName ? <code className="sr-rebind-keyid" title={keyId}>{keyId}</code> : null}
          </div>
          <div className="sr-rebind-actions">
            <Button variant="outline" size="sm" disabled={loading || submitting} onClick={() => void loadCandidates({ clearError: true })}>
              <RefreshCw size={13} aria-hidden="true" /> {t('刷新')}
            </Button>
          </div>
        </div>
        <p className="sr-rebind-hint form-hint">
          {t('仅展示该会话网关 Key 权限内且支持原请求模型（原生或模型映射）的提供商与渠道。改绑后新渠道侧上下文缓存将重新建立。')}
        </p>
        {notice ? (
          <p className="sr-rebind-notice" role="alert">
            {notice}
          </p>
        ) : null}
        <div className="sr-rebind-search sr-rebind-toolbar">
          <input
            type="search"
            className="form-input sr-rebind-search-input"
            placeholder={t('搜索提供商、渠道或映射目标模型')}
            aria-label={t('搜索提供商、渠道或映射目标模型')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {!loading && groups.length > 1 ? (
            <Button variant="outline" size="sm" disabled={hasSearch} onClick={toggleAllGroups}>
              {allCollapsed ? t('展开全部') : t('折叠全部')}
            </Button>
          ) : null}
        </div>
        <div className="sr-rebind-list">
          {loading ? (
            <div className="sr-rebind-loading" role="status">
              <Loading text={t('正在加载可改绑渠道…')} />
            </div>
          ) : null}
          {!loading && !error
            ? groups.map((group) => {
                const selectableCount = group.items.filter((item) => item.selectable).length;
                const isOpen = hasSearch || !collapsedProviders[group.provider];
                return (
                  <div className="sr-rebind-group" key={group.provider}>
                    <button
                      type="button"
                      className="sr-rebind-group-head"
                      aria-expanded={isOpen}
                      onClick={() => {
                        if (hasSearch) return;
                        setCollapsedProviders((prev) => {
                          const next = { ...prev };
                          if (next[group.provider]) delete next[group.provider];
                          else next[group.provider] = true;
                          return next;
                        });
                      }}
                    >
                      <ChevronDown
                        size={14}
                        aria-hidden="true"
                        style={{ transform: isOpen ? undefined : 'rotate(-90deg)', flexShrink: 0 }}
                      />
                      <b>{group.providerLabel || group.provider}</b>
                      <span>{t('{{selectable}} / {{total}} 可选', { selectable: selectableCount, total: group.items.length })}</span>
                    </button>
                    {isOpen ? (
                    <div className="sr-rebind-group-items">
                      {group.items.map((item) => {
                        const badge = candidateBadge(item, t);
                        const isSelected = selectedId === item.candidateId;
                        const disabled = !item.selectable || item.current || submitting;
                        return (
                          <button
                            type="button"
                            key={item.candidateId}
                            disabled={disabled}
                            aria-pressed={isSelected}
                            data-candidate-id={item.candidateId}
                            className={`sr-rebind-item${isSelected ? ' is-selected' : ''}${item.current ? ' is-current' : ''}${!item.selectable ? ' is-disabled' : ''}`}
                            onClick={() => {
                              if (!disabled) setSelectedId(item.candidateId);
                            }}
                          >
                            <span className={`sr-rebind-radio${isSelected ? ' is-checked' : ''}`} aria-hidden="true" />
                            <span className="sr-rebind-item-main">
                              <span className="sr-rebind-item-title">
                                <b>{item.channelName || item.channelId}</b>
                                {item.source === 'plugin_account' && item.modelId ? (
                                  <Badge tone="info">{t('映射 → {{model}}', { model: item.modelId })}</Badge>
                                ) : null}
                              </span>
                              {item.reason ? <span className="sr-rebind-item-reason">{item.reason}</span> : null}
                            </span>
                            <Badge tone={badge.tone}>{badge.label}</Badge>
                          </button>
                        );
                      })}
                    </div>
                    ) : null}
                  </div>
                );
              })
            : null}
          {!loading && !error && !groups.length ? (
            <EmptyState
              message={search ? t('没有匹配的候选渠道') : t('当前没有可供改绑的兼容渠道')}
              action={
                search ? (
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    {t('重置筛选')}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
          {error ? (
            <div className="sr-rebind-error" role="alert">
              <p>{error}</p>
              <Button variant="outline" size="sm" onClick={() => void loadCandidates({ clearError: true })}>
                {t('重试')}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

export default StickyRebindDialog;

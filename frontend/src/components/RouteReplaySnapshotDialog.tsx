/**
 * RouteReplaySnapshotDialog — 「当时配置 vs 当前配置」双列对比弹窗 + 成员模型快照
 * （对照上游 Agent2API ui-islands/routing-exec-snapshot.tsx 的 RoutingSnapshotDialog /
 * SnapshotMembers，一比一搬运缺口 D1 / D5）。
 *
 * ── 数据从哪来 ──────────────────────────────────────────────────
 * 「当时」半边 = 回放快照（GET /api/routing/replay/{request_id} 的 route_config，
 * AIGX 只有 strategy / sticky_enabled 两项，其余项无数据时显示「未记录」）。
 * 「当前」半边 = GET /api/routing/workspace?model=…（RoutingWorkspaceView：
 * settings.strategy / settings.sticky / customized / configuredModels）。
 *
 * ── 与上游的差异（诚实标注）─────────────────────────────────────
 * - 上游还有 groupId / providerScope / 成员模型参与本路由 / 「查看当前配置」
 *   跳转 —— AIGX 后端 route_config 快照没落这些字段，对应行以「未记录」占位，
 *   成员行只在后端补 route_config.members 后出现（缺口见 D5）。
 * - 文案走 i18n（key = 中文原文，译文在 zh/en.json）。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Modal } from './ui';
import './routing/RoutingShell.css';

/** 当时的成员模型快照（上游 configSnapshot.members 对齐位；后端未落库时整组缺省） */
export interface SnapshotMember {
  id?: string;
  model: string;
  provider?: string;
  included?: boolean;
  accountCount?: number;
  /** 被全局可见性规则挡下的原因（A2A 3.6.6 blockedReason；模型管理停用/关闭映射） */
  blockedReason?: string;
}

/** 扩展后的 route_config（上游 configSnapshot 对齐位；members 后端未落库时缺省） */
export interface RouteConfigExt {
  strategy?: string;
  sticky_enabled?: boolean;
  /** 生效优先级：会话粘滞是否高于消耗顺序（A2A 3.6.1 `sticky_beats_order`） */
  sticky_beats_order?: boolean;
  /** 本次粘性命中是否因「消耗顺序优先」让位（A2A `sticky_demoted`） */
  sticky_demoted?: boolean;
  members?: SnapshotMember[];
}

/** 当前配置读取状态（三态：读取中 / 读到了 / 读失败） */
type CurrentState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      strategy?: string;
      sticky?: string;
      customized: boolean;
      model?: string | null;
    };

/** sticky 档位 → 文案（对照上游 stickyLabel；AIGX StickyMode = auto/session/turn/off） */
function stickyText(v: string | undefined, t: (k: string) => string): string {
  switch (v) {
    case 'auto': return t('自动');
    case 'session': return t('会话内');
    case 'turn': return t('每轮');
    case 'off': return t('关闭');
    default: return v || t('未记录');
  }
}

export function RouteReplaySnapshotDialog({
  model,
  strategy,
  stickyEnabled,
  capturedAt,
  onClose,
}: {
  /** 请求当时的模型（当前配置按它查 workspace 覆盖） */
  model: string;
  /** 当时快照：选路方式 */
  strategy?: string;
  /** 当时快照：会话粘滞开关 */
  stickyEnabled?: boolean;
  /** 当时快照的记录时刻（unix ms；无则不显示「记录时间」行） */
  capturedAt: number | null;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [current, setCurrent] = useState<CurrentState>({ kind: 'loading' });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    setCurrent({ kind: 'loading' });
    void (async () => {
      try {
        const res = await api.getRoutingWorkspace(model || undefined);
        if (!alive) return;
        const w = res?.data;
        if (!w || !w.settings) throw new Error(t('路由接口返回了不完整的数据'));
        setCurrent({
          kind: 'ready',
          strategy: w.settings.strategy,
          sticky: w.settings.sticky,
          customized: Boolean(w.customized),
          model: w.model ?? null,
        });
      } catch (err) {
        if (!alive) return;
        setCurrent({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => { alive = false; };
    // t 只用于错误文案，无需触发重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, revision]);

  const scopeText = (ready: Extract<CurrentState, { kind: 'ready' }>): string =>
    ready.customized ? t('模型独立配置 · {{model}}', { model: ready.model || model || '—' }) : t('继承全局配置');

  const loadingText = current.kind === 'loading' ? t('正在读取…') : '—';
  const currentStrategy = current.kind === 'ready' ? (current.strategy || '—') : loadingText;
  const currentSticky = current.kind === 'ready' ? stickyText(current.sticky, t) : loadingText;
  const currentScope = current.kind === 'ready' ? scopeText(current) : loadingText;

  const rows: Array<{ label: string; before: string; after: string }> = [
    { label: t('配置范围'), before: t('未记录'), after: currentScope },
    { label: t('选路方式'), before: strategy || t('未记录'), after: currentStrategy },
    {
      label: t('会话粘滞'),
      before: stickyEnabled != null ? (stickyEnabled ? t('启用') : t('关闭')) : t('未记录'),
      after: currentSticky,
    },
  ];

  return (
    <Modal open onClose={onClose} title={t('当时配置与当前配置')} size="lg">
      <p className="rr-note" style={{ marginTop: 0 }}>
        {t('历史只读，当前配置的修改不会改变这条请求的快照。')}
      </p>

      {/* 双列对比表（对照上游 .routing-config-compare；一致 = 淡化 data-same 标记） */}
      <div className="rr-snapdlg-compare" role="table" aria-label={t('当时配置与当前配置')}>
        <div role="row" className="rr-snapdlg-row is-heading">
          <span role="columnheader">{t('配置项')}</span>
          <span role="columnheader">{t('当时')}</span>
          <span role="columnheader">{t('当前配置')}</span>
        </div>
        {rows.map((row) => (
          <div
            key={row.label}
            role="row"
            data-same={row.before === row.after ? '' : undefined}
            className="rr-snapdlg-row"
          >
            <span role="rowheader" className="rr-snapdlg-label">{row.label}</span>
            <span role="cell" className="rr-mono rr-snapdlg-val" data-label={t('当时')}>{row.before}</span>
            <span role="cell" className="rr-mono rr-snapdlg-val" data-label={t('当前配置')}>{row.after}</span>
          </div>
        ))}
      </div>

      {current.kind === 'loading' ? <p className="rr-note">{t('正在读取当前配置…')}</p> : null}
      {current.kind === 'error' ? (
        <p className="rr-step-err" role="alert">
          {current.message}
          <button type="button" className="rr-exec-reset" style={{ marginLeft: 8 }} onClick={() => setRevision((v) => v + 1)}>
            {t('重试')}
          </button>
        </p>
      ) : null}

      {/* 当时快照的静态事实（对照上游「请求当时的配置」节；成员快照后端未落库时无行） */}
      <section style={{ marginTop: 14 }}>
        <h4 style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 600 }}>{t('请求当时的配置')}</h4>
        <dl className="rr-exec-definitions">
          {capturedAt != null ? (
            <div>
              <dt>{t('记录时间')}</dt>
              <dd>{new Date(capturedAt).toLocaleString()}</dd>
            </div>
          ) : null}
          <div>
            <dt>{t('选路方式')}</dt>
            <dd className="rr-mono">{strategy || t('未记录')}</dd>
          </div>
          <div>
            <dt>{t('会话粘滞')}</dt>
            <dd>{stickyEnabled != null ? (stickyEnabled ? t('启用') : t('关闭')) : t('未记录')}</dd>
          </div>
        </dl>
      </section>
    </Modal>
  );
}

/** 成员模型快照列表（上游 SnapshotMembers；members 由回放快照 route_config.members 带出，
 *  后端未落库时调用方不渲染本组件）。 */
export function SnapshotMembers({ members }: { members: SnapshotMember[] }): JSX.Element {
  const { t } = useTranslation();
  // 已知 blockedReason 映射到 i18n（key 与后端原文逐字一致）；未知原因原文兜底，
  // 后端将来新增原因时不至于显示空白。
  const knownBlockedReason = (reason: string): string => {
    if (reason === '模型已在模型管理中关闭（启用/映射开关），配置保留但不参与转发') {
      return t('模型已在模型管理中关闭（启用/映射开关），配置保留但不参与转发');
    }
    return reason;
  };
  return (
    <div className="rr-snapshot-members" style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
      {members.map((m, i) => (
        <div key={m.id ?? `${m.model}-${i}`} className="rr-snapshot-member" style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12 }}>
          <code className="rr-mono">{m.model}</code>
          <span style={{ color: 'var(--text-muted, #888)' }}>
            {m.provider ? `${m.provider} · ` : ''}
            {m.included
              ? t('参与本路由')
              : m.blockedReason
                ? t('未参与本路由：{{reason}}', { reason: knownBlockedReason(m.blockedReason) })
                : t('未参与本路由')}
            {' · '}
            {t('{{n}} 个账号', { n: m.accountCount ?? 0 })}
          </span>
        </div>
      ))}
    </div>
  );
}
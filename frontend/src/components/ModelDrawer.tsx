// 统一模型详情抽屉（右侧）—— 对照 Agent2API 3.6.1
// `ui-islands/src/islands/models/models-drawer.tsx` + `models-drawer-tabs.tsx`。
//
// 把原本分散在三个弹窗里的三块内容整合进一处抽屉、用标签页切换：
//   · 映射与等级（MappingTab）：对外绑定清单 + 思考等级 + 新增别名；
//   · 能力与规格（CapabilitiesTab）：请求协议（自定义家）/ 上下文与输出 / 能力声明 /
//     思考档位（只读）/ 可见性；
//   · 计价与来源（PricingTab）：关联对外名称（只读）/ 模型元信息 / 移除自定义登记。
//
// 与旧弹窗（ModelCapabilityDialog / 价格弹窗 / 元信息覆盖弹窗）的关系：
// 抽屉是**行级**（provider × model）的详情面，整合了「这一行」的全部可编辑项；
// 「目录级元信息覆盖」（按模型名、跨所有来源的默认声明）仍由 ModelManage 里
// 的元信息弹窗承担，两者职责不同，不合并。
//
// 数据与写入仍走既有端点（写接口回读完整视图），组件只负责收集输入与调用。

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  FlaskConical,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useToast } from './Toast';
import { Button, Switch, Tabs } from './ui';
import { useDialogBehavior, useFocusTrap } from '../lib/useDialogBehavior';
import { copyText } from '../lib/clipboard';
import type { AliasEntry, ManagedModel, ManageView } from '../types';
import type { ModelTestTarget } from './ModelTestDialog';
import ConfirmDialog from './ConfirmDialog';
import AliasPricingImpact, { aliasPricingCatalogKey } from './AliasPricingImpact';
import { isAdmin } from '../lib/utils';

export type ModelDrawerTab = 'mapping' | 'caps' | 'pricing';

/** 一条映射能绑的候选等级（三级回落，对齐 A2A `levels()`） */
const FALLBACK_REASONING_LEVELS: readonly string[] = [
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
/** 「自定义等级」下拉哨兵：选中只是把输入框露出来，不是真等级 */
const CUSTOM_LEVEL = '__custom__';

/** 从后端下发的模型思考档位收窄候选：声明非空用它，否则回落通用表。 */
function reasoningCandidates(model: ManagedModel): string[] {
  const declared = model.reasoning_levels;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared.filter((l) => typeof l === 'string' && l.trim().length > 0);
  }
  return [...FALLBACK_REASONING_LEVELS];
}

function visibilityLabel(
  model: ManagedModel,
  t: (s: string) => string,
): { text: string; tone: 'visible' | 'hidden' | 'undeclared' } {
  const raw = (model.visibility ?? '').toLowerCase();
  if (raw === 'hidden') return { text: t('官方不展示'), tone: 'hidden' };
  if (raw === 'shown' || raw === 'visible') return { text: t('官方客户端可见'), tone: 'visible' };
  return { text: t('未提供判据'), tone: 'undeclared' };
}

const SOURCE_LABEL: Record<string, string> = {
  upstream: '上游声明',
  modelsdev: 'models.dev 补齐',
  undeclared: '未声明',
};

/* ─── 映射与等级 ───────────────────────────────────────────── */

function MappingTab({
  model,
  onChanged,
}: {
  model: ManagedModel;
  onChanged: (view?: ManageView) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const queryClient = useQueryClient();
  const markMappingSaved = (view?: ManageView): void => {
    void queryClient.invalidateQueries({ queryKey: aliasPricingCatalogKey, refetchType: 'none' });
    onChanged(view);
  };
  const [newAlias, setNewAlias] = useState('');
  const [newLevel, setNewLevel] = useState('');
  const [customLevel, setCustomLevel] = useState('');
  const [saving, setSaving] = useState(false);
  const [pendingAlias, setPendingAlias] = useState<string | null>(null);
  /** P2-20：删除映射需二次确认（与列表页删除同口径） */
  const [confirmAlias, setConfirmAlias] = useState<string | null>(null);

  const candidates = reasoningCandidates(model);
  const defaultOn = model.default_enabled ?? model.enabled;
  const aliasEntries: AliasEntry[] = model.alias_entries?.length
    ? model.alias_entries
    : model.aliases.map((a): AliasEntry => ({ alias: a, target: model.id, enabled: true }));

  const levelToSave = newLevel === CUSTOM_LEVEL ? customLevel.trim() : newLevel;

  async function toggleDefault(next: boolean): Promise<void> {
    try {
      const res = await api.setModelEnabled(model.provider, model.id, next);
      markMappingSaved(res?.data);
      addToast(next ? t('已启用') : t('已禁用'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function toggleAlias(alias: string, next: boolean): Promise<void> {
    setPendingAlias(alias);
    try {
      const res = await api.setModelAliasState(alias, next);
      markMappingSaved(res?.data);
      addToast(next ? t('映射已启用') : t('映射已关闭'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPendingAlias(null);
    }
  }

  async function addAlias(): Promise<void> {
    const wanted = newAlias.trim();
    if (!wanted) {
      addToast(t('请填写对外映射名'), 'error');
      return;
    }
    setSaving(true);
    try {
      const res = await api.setModelAlias(wanted, model.id, undefined, levelToSave || undefined);
      markMappingSaved(res?.data);
      addToast(t('已添加映射') + `：${wanted} → ${model.id}`);
      setNewAlias('');
      setNewLevel('');
      setCustomLevel('');
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function removeAlias(alias: string): Promise<void> {
    try {
      const res = await api.removeModelAlias(alias);
      markMappingSaved(res?.data);
      addToast(t('已删除映射'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  return (
    <div className="mmd-tab">
      <section className="mmd-section">
        <h4 className="mmd-section-title">
          {t('当前对外绑定')}（{aliasEntries.length + 1}）
        </h4>
        <div className="mmd-bind-card">
          <Switch checked={defaultOn} onChange={(n) => void toggleDefault(n)} ariaLabel={`${t('默认绑定')} ${model.id}`} />
          <code className="mmd-bind-name">{model.id}</code>
          <span className="mmd-arrow">→</span>
          <code className="mmd-bind-target">{model.id}</code>
          <span className="mmd-badge">{t('默认')}</span>
        </div>
        {aliasEntries.map((entry) => (
          <div key={entry.alias} className={`mmd-bind-card${entry.enabled ? '' : ' is-off'}`}>
            <Switch
              checked={entry.enabled}
              onChange={(n) => void toggleAlias(entry.alias, n)}
              disabled={pendingAlias === entry.alias}
              ariaLabel={`${entry.enabled ? t('关闭') : t('启用')}映射 ${entry.alias}`}
            />
            <code className="mmd-bind-name" title={t('点击复制')} onClick={() => void navigator.clipboard?.writeText(entry.alias)}>
              {entry.alias}
            </code>
            <span className="mmd-arrow">→</span>
            <code className="mmd-bind-target">{entry.target}</code>
            {entry.reasoning_effort ? <span className="mmd-level-chip">{entry.reasoning_effort}</span> : null}
            <button type="button" className="mmd-icon-btn danger" title={t('删除映射')} onClick={() => setConfirmAlias(entry.alias)}>
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </section>

      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('新增对外别名')}</h4>
        <div className="mmd-form">
          <label className="mmd-label">{t('对外映射名（下游请求时用）')}</label>
          <input
            className="form-input"
            maxLength={128}
            placeholder="gpt-4o"
            autoComplete="off"
            value={newAlias}
            disabled={saving}
            onChange={(e) => setNewAlias(e.target.value)}
          />
          <label className="mmd-label">{t('思考等级（不覆盖 = 跟随客户端）')}</label>
          <select
            className="form-input"
            value={newLevel === '' ? '' : newLevel === CUSTOM_LEVEL ? CUSTOM_LEVEL : newLevel}
            disabled={saving}
            onChange={(e) => setNewLevel(e.target.value)}
          >
            <option value="">{t('不覆盖（跟随客户端请求）')}</option>
            {candidates.map((level) => (
              <option key={level} value={level}>{level}</option>
            ))}
            <option value={CUSTOM_LEVEL}>{t('自定义等级…')}</option>
          </select>
          {newLevel === CUSTOM_LEVEL ? (
            <input
              className="form-input"
              maxLength={32}
              placeholder={t('自定义等级（例如 custom-high）')}
              value={customLevel}
              disabled={saving}
              onChange={(e) => setCustomLevel(e.target.value)}
            />
          ) : null}
          {isAdmin() && newAlias.trim() && (
            <AliasPricingImpact before={null} after={{ alias: newAlias.trim(), target: model.id }} />
          )}
          <div className="mmd-form-foot">
            <span className="mmd-hint">
              {newAlias.trim() ? (
                <>
                  {t('下游请求')} <code>{newAlias.trim()}</code> → <code>{model.id}</code>
                  {levelToSave ? ` · ${levelToSave}` : ''}
                </>
              ) : (
                t('填上对外名后，这里会显示实际转发链路')
              )}
            </span>
            <Button variant="primary" size="sm" disabled={saving || !newAlias.trim()} onClick={() => void addAlias()}>
              {saving ? <Loader2 size={12} className="mmd-spin" /> : null}
              {t('添加映射')}
            </Button>
          </div>
        </div>
      </section>

      {/* P2-20：删除映射二次确认 */}
      <ConfirmDialog
        state={confirmAlias ? {
          title: t('删除映射'),
          message: `${t('确定删除对外映射')}「${confirmAlias}」？`,
          confirmText: t('删除'),
          danger: true,
          onConfirm: () => {
            const alias = confirmAlias;
            setConfirmAlias(null);
            if (alias) void removeAlias(alias);
          },
        } : null}
        onClose={() => setConfirmAlias(null)}
      />
    </div>
  );
}

/* ─── 能力与规格 ───────────────────────────────────────────── */

function CapabilitiesTab({
  model,
  onChanged,
}: {
  model: ManagedModel;
  onChanged: (view?: ManageView) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [saving, setSaving] = useState(false);

  const flags = model.capability_flags;
  const inTok = flags?.maxInputTokens ?? model.context_length ?? null;
  const outTok = model.max_output_tokens ?? flags?.maxOutputTokens ?? null;
  const ctxSrc = String(model.cap_sources?.context_length ?? '');
  const outSrc = String(model.cap_sources?.max_output_tokens ?? '');

  const vis = visibilityLabel(model, t);
  const reasoning = model.reasoning_levels ?? [];
  const reasoningSource = model.reasoning_source ?? '';

  /** 三态能力编辑：把当前标签集转成 bool|null 提交（provider 维度） */
  async function saveCapabilities(patch: Record<string, boolean | null>): Promise<void> {
    setSaving(true);
    try {
      await api.setModelCapabilities(model.provider, model.id, patch);
      addToast(t('能力声明已保存'));
      onChanged();
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  }

  const capRows: Array<{ key: string; label: string; value: boolean | null | undefined }> = [
    { key: 'supportsToolCall', label: t('工具调用'), value: flags?.supportsToolCall },
    { key: 'supportsImages', label: t('图片识别'), value: flags?.supportsImages },
    { key: 'supportsVideo', label: t('视频识别'), value: flags?.supportsVideo },
    { key: 'supportsReasoning', label: t('支持思考'), value: flags?.supportsReasoning },
  ];

  return (
    <div className="mmd-tab">
      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('上下文与输出上限')}</h4>
        <div className="mmd-spec-grid">
          <div className="mmd-spec">
            <span className="mmd-spec-label">{t('上下文窗口')}</span>
            <span className="mmd-spec-value">{inTok != null ? inTok.toLocaleString('en-US') : '—'}</span>
            <span className="mmd-spec-src">{ctxSrc ? t(SOURCE_LABEL[ctxSrc] ?? ctxSrc) : t('未声明')}</span>
          </div>
          <div className="mmd-spec">
            <span className="mmd-spec-label">{t('最大输出 Token')}</span>
            <span className="mmd-spec-value">{outTok != null ? outTok.toLocaleString('en-US') : '—'}</span>
            <span className="mmd-spec-src">{outSrc ? t(SOURCE_LABEL[outSrc] ?? outSrc) : t('未声明')}</span>
          </div>
        </div>
      </section>

      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('能力声明（通知下游客户端）')}</h4>
        <div className="mmd-cap-list">
          {capRows.map((row) => (
            <div key={row.key} className="mmd-cap-row">
              <span className="mmd-cap-label">{row.label}</span>
              <div className="mm-seg" role="group" aria-label={row.label}>
                {(
                  [
                    [null, t('继承')],
                    [true, t('支持')],
                    [false, t('不支持')],
                  ] as Array<[boolean | null, string]>
                ).map(([value, label]) => (
                  <button
                    key={String(value)}
                    type="button"
                    className={`mm-seg-btn${(row.value ?? null) === value ? ' active' : ''}`}
                    disabled={saving}
                    onClick={() => void saveCapabilities({ [row.key]: value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        {model.tool_calling_mode ? (
          <p className="mmd-hint">
            {model.tool_calling_mode === 'emulated'
              ? t('此模型的工具调用由网关模拟，实际执行与权限确认由客户端负责。')
              : t('网页工具模拟已关闭；修改能力声明不会开启实际适配')}
          </p>
        ) : null}
      </section>

      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('思考档位（只读）')}</h4>
        {reasoning.length > 0 ? (
          <div className="mmd-reasoning-box">
            <div className="mmd-reasoning-levels">
              {reasoning.map((level) => (
                <span key={level} className="mmd-level-chip">
                  {level}
                  {level === model.reasoning_default_level ? <em> · {t('默认')}</em> : null}
                </span>
              ))}
            </div>
            <span className="mmd-hint">
              {t('来源')}：{t(SOURCE_LABEL[reasoningSource] ?? (reasoningSource || '未声明'))}
              {model.reasoning_fixed_level ? ` · ${t('固定档位')} ${model.reasoning_fixed_level}` : ''}
            </span>
          </div>
        ) : (
          <p className="mmd-hint">
            {reasoningSource === 'upstream'
              ? t('上游声明该模型不支持思考档位')
              : t('上游未声明可用思考档位，映射可回落通用档位表')}
          </p>
        )}
      </section>

      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('官方可见性')}</h4>
        <div className="mmd-kv">
          <span className="mmd-kv-key">{t('可见性判据')}</span>
          <span className={`mmd-vis-tag ${vis.tone}`}>{vis.text}</span>
        </div>
      </section>
    </div>
  );
}

/* ─── 计价与来源 ───────────────────────────────────────────── */

type PricingLinkState = 'published' | 'mapped' | 'disabled' | 'unconfirmed';

function linkedPricingNames(model: ManagedModel, publishedIds: readonly string[]) {
  const names = new Map<string, { name: string; status: PricingLinkState; pricingName?: string }>();
  const canonical = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const published = new Map(publishedIds.map((name) => [canonical(name), name]));
  const add = (name: string, enabled?: boolean, direct = false) => {
    const key = canonical(name);
    if (!key.trim() || names.has(key)) return;
    const directName = direct && enabled === true ? published.get(key) : undefined;
    const mapped = !direct && enabled === true;
    names.set(key, {
      name,
      status: directName ? 'published' : mapped ? 'mapped' : enabled === false ? 'disabled' : 'unconfirmed',
      pricingName: directName ?? (mapped ? name : undefined),
    });
  };
  if (model.default_enabled === true && model.sources.length > 0) add(model.id, true, true);
  if (model.alias_entries != null) {
    for (const entry of model.alias_entries) {
      // Explicit alias entries identify their target. Cross-row bindings may
      // share a spelling, but they do not prove a price belongs to this row.
      if (canonical(entry.target) === canonical(model.id)) {
        add(entry.alias, entry.enabled);
      }
    }
  } else {
    // Older backends supply names but not binding state. Never infer a
    // published alias or an editable catalog row from that flat list.
    for (const name of model.aliases) add(name);
  }
  return [...names.values()];
}

function PricingTab({
  model,
  publishedRequestIds = [],
  onRemoved,
}: {
  model: ManagedModel;
  publishedRequestIds?: readonly string[];
  onRemoved: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [confirmRemoveCustom, setConfirmRemoveCustom] = useState(false);
  const linkedNames = linkedPricingNames(model, publishedRequestIds);

  const sourceText = model.source === 'manual'
    ? t('手动登记')
    : model.source === 'remote'
      ? t('上游远程目录')
      : model.source === 'builtin'
        ? t('内置静态清单')
        : model.source === 'modelsdev'
          ? t('社区目录兜底')
          : '—';

  const peak = model.peak;

  return (
    <div className="mmd-tab">
      <section className="mmd-section">
        <h4 className="mmd-section-title">
          {t('关联的对外模型名')}
          {peak ? (
            <span className={`mmd-peak-chip${peak.inPeak ? ' in-peak' : ''}`}>
              {peak.kind === 'deepseek' ? t('DeepSeek 峰谷') : t('Ollama 峰谷')}
              {peak.inPeak ? ` · ${t('高峰')} ×${peak.factor}` : ` · ${t('低谷')}`}
            </span>
          ) : null}
        </h4>
        <p className="mmd-hint">{t('客户售价按对外模型名在「模型价格」维护；这里的渠道模型只显示关联信息。')}</p>
        {linkedNames.length > 0 ? (
          <ul className="mmd-sales-links">
            {linkedNames.map(({ name, status, pricingName }) => (
              <li key={name}>
                {pricingName ? (
                  <Link
                    className="mmd-sales-link"
                    to={`/pricing?${new URLSearchParams({ model: pricingName })}`}
                    aria-label={t('查看「{{model}}」的模型价格', { model: name })}
                  >{name}</Link>
                ) : <span className="mmd-sales-name">{name}</span>}
                <span className="mmd-hint">
                  {status === 'published' ? t('已出现在对外模型清单')
                    : status === 'mapped' ? t('映射已启用，未核实上架')
                      : status === 'disabled' ? t('已停用') : t('未确认出现在对外清单')}
                </span>
              </li>
            ))}
          </ul>
        ) : <p className="mmd-hint">{t('没有可确认的对外名称关联。')}</p>}
        <div className="mmd-sales-actions">
          <Link className="btn btn-outline btn-sm" to="/pricing">{t('打开模型价格')}</Link>
        </div>
      </section>

      <section className="mmd-section">
        <h4 className="mmd-section-title">{t('模型元信息')}</h4>
        <dl className="mmd-meta-dl">
          <div><dt>{t('归属方')}</dt><dd>{model.owned_by || '—'}</dd></div>
          <div><dt>{t('清单来源')}</dt><dd>{sourceText}</dd></div>
          <div><dt>{t('承载方')}</dt><dd>{model.sources.map((s) => s.name).filter(Boolean).join('、') || t('无承载方')}</dd></div>
        </dl>
      </section>

      {(model.source === 'manual') ? (
        <section className="mmd-section">
          <div className="mmd-danger-row">
            <div>
              <div className="mmd-danger-title">{t('移除此模型登记')}</div>
              <div className="mmd-hint">{t('移除后不再出现在接口列表，请求也会被拒绝')}</div>
            </div>
            <Button variant="danger" size="sm" onClick={() => setConfirmRemoveCustom(true)}>{t('移除')}</Button>
          </div>
        </section>
      ) : null}

      <ConfirmDialog
        state={confirmRemoveCustom ? {
          title: t('移除此模型登记'),
          message: t('移除后不再出现在接口列表，请求也会被拒绝。确定移除？'),
          confirmText: t('移除'),
          danger: true,
          onConfirm: () => { setConfirmRemoveCustom(false); onRemoved(); },
        } : null}
        onClose={() => setConfirmRemoveCustom(false)}
      />
    </div>
  );
}

/* ─── 抽屉主体 ─────────────────────────────────────────────── */

interface ModelDrawerProps {
  model: ManagedModel;
  shownModels: ManagedModel[];
  initialTab?: ModelDrawerTab;
  routingAction?: ReactNode;
  publishedRequestIds?: readonly string[];
  onNavigate: (model: ManagedModel) => void;
  onClose: () => void;
  onChanged: (view?: ManageView) => void;
  onOpenTest: (target: ModelTestTarget) => void;
  onRemoveCustom: (model: ManagedModel) => void;
}

export default function ModelDrawer({
  model,
  shownModels,
  initialTab = 'mapping',
  routingAction,
  publishedRequestIds,
  onNavigate,
  onClose,
  onChanged,
  onOpenTest,
  onRemoveCustom,
}: ModelDrawerProps): JSX.Element {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ModelDrawerTab>(initialTab);

  const index = shownModels.findIndex(
    (m) => m.provider === model.provider && m.id === model.id,
  );
  const total = shownModels.length;

  useEffect(() => {
    setTab(initialTab);
  }, [model.provider, model.id, initialTab]);

  const drawerRef = useRef<HTMLElement>(null);
  // FE-23：Esc 走模块级弹窗栈（确认框叠在上层时只关确认框）；
  // Tab 焦点圈定 + 打开时移入焦点。
  useDialogBehavior({ open: true, onClose });
  useFocusTrap(true, drawerRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      // FE-23：确认框 / 子弹窗打开时冻结抽屉的 ↑↓ 快捷键 ——
      // 否则焦点在确认框「取消」上按 ↓ 会把背景模型切走，确认文案与上下文错位。
      // Esc 已交给 useDialogBehavior，不在这里处理。
      if (document.activeElement?.closest('.modal-overlay, .ui-modal-overlay, .mcd-overlay')) return;
      if (e.key === 'ArrowUp' && index > 0) {
        e.preventDefault();
        onNavigate(shownModels[index - 1]);
      } else if (e.key === 'ArrowDown' && index >= 0 && index < total - 1) {
        e.preventDefault();
        onNavigate(shownModels[index + 1]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, total, shownModels, onNavigate]);

  const tabs = useMemo(
    () => [
      { key: 'mapping' as const, label: t('映射与等级') },
      { key: 'caps' as const, label: t('能力与规格') },
      { key: 'pricing' as const, label: t('计价与来源') },
    ],
    [t],
  );

  return (
    /* FE-25：抽屉承载「新增对外别名」等大表单草稿，点遮罩不关闭（× / Esc 仍可关） */
    <div className="mmd-overlay">
      <aside
        className="mmd-drawer"
        ref={drawerRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t('模型配置')}
      >
        <header className="mmd-head">
          <div className="mmd-head-top">
            <span className="mmd-provider-tag">{model.provider_label}</span>
            {total > 1 && index >= 0 ? (
              <div className="mmd-nav">
                <button type="button" className="mmd-icon-btn" disabled={index <= 0} title={t('上一个模型（↑）')} onClick={() => onNavigate(shownModels[index - 1])}>
                  <ChevronUp size={13} />
                </button>
                <button type="button" className="mmd-icon-btn" disabled={index >= total - 1} title={t('下一个模型（↓）')} onClick={() => onNavigate(shownModels[index + 1])}>
                  <ChevronDown size={13} />
                </button>
                <span className="mmd-nav-count">{index + 1}/{total}</span>
              </div>
            ) : null}
            <div className="mmd-head-spacer" />
            <Button variant="outline" size="sm" disabled={model.sources.length === 0} onClick={() => onOpenTest({ provider: model.provider, providerLabel: model.provider_label, model })}>
              <FlaskConical size={12} />
              {t('测试')}
            </Button>
            <button type="button" className="mmd-icon-btn" title={t('关闭')} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
          <div className="mmd-head-title">
            <code className="mmd-model-id" title={t('点击复制')} onClick={() => void copyText(model.id)}>
              {model.id}
            </code>
            <Copy size={13} className="mmd-copy-icon" onClick={() => void copyText(model.id)} />
          </div>
          <Tabs items={tabs} active={tab} onChange={(k) => setTab(k)} ariaLabel={t('配置分类')} />
        </header>

        <div className="mmd-body">
          {/* P2-20：三个 Tab 保持挂载（仅隐藏）—— 切 Tab 不再丢弃未保存的
              别名草稿；各 Tab 均无挂载时请求，多挂两个不产生额外流量。 */}
          <div style={{ display: tab === 'mapping' ? undefined : 'none' }}>
            <MappingTab key={JSON.stringify([model.provider, model.id])} model={model} onChanged={onChanged} />
          </div>
          <div style={{ display: tab === 'caps' ? undefined : 'none' }}>
            <CapabilitiesTab model={model} onChanged={onChanged} />
          </div>
          <div style={{ display: tab === 'pricing' ? undefined : 'none' }}>
            <PricingTab model={model} publishedRequestIds={publishedRequestIds} onRemoved={() => onRemoveCustom(model)} />
          </div>
        </div>

        <footer className="mmd-foot">
          <span className="mmd-hint">{total > 1 ? t('支持 ↑ ↓ 切换上下模型') : ''}</span>
          {routingAction}
          <Button variant="outline" size="sm" onClick={onClose}>{t('关闭')}</Button>
        </footer>
      </aside>
    </div>
  );
}

/**
 * 破甲控制台的**分组元数据**（纯数据 + 纯函数，不含 JSX）。
 *
 * 为什么要这张表：破甲页有 10 个开关 + 两张词表 + 模板 / 预设 / 技能四类配置，
 * 平铺在 5.6k 行里，用户进来看到的是「几十个字段」，找不到「我该先配什么」。
 * 分组本身不改变数据面行为，只改变「先看哪一组、哪一组当前在生效」。
 *
 * 三条纪律（改这张表前先读）：
 * 1. **不收窄能力**：分组只决定「折叠 / 展开」，任何字段都必须仍然可达——
 *    折叠起来也算可达，但**不能**有字段既不在组里、也没有独立入口（漏一个就等于删了它）。
 * 2. 首次进入默认展开，后续读取用户保留的折叠状态。
 * 3. 总开关关闭时，四个相关组初始收起，可临时展开预先配置，且不改变启用时的折叠偏好。
 */
import type { PurgeSettings } from '../types';

/** 分组 id（同时也是 localStorage 里的折叠标记）。 */
export type PurgeGroupId =
  | 'stats'
  | 'summary'
  | 'base'
  | 'preset'
  | 'governance'
  | 'resilience'
  | 'skills'
  | 'advanced'
  | 'preview';

export interface PurgeGroupMeta {
  id: PurgeGroupId;
  /** i18n key（= 中文原文） */
  label: string;
  /** 一句话：这一组是干什么的（折叠时也显示，避免「不知道这组里有什么」） */
  hint: string;
  /** 页内导航锚点（与 `data-purge-fix` 同名；null = 不参与页内导航） */
  anchor: string | null;
  /** 总开关关闭时是否强制收起（见文件头第 3 条） */
  forceCollapseWhenOff: boolean;
  /** 默认是否展开 */
  defaultOpen: boolean;
}

/** 与页面阅读顺序一致。默认展开，保留用户自行折叠的选择。 */
export const PURGE_GROUPS: readonly PurgeGroupMeta[] = [
  {
    id: 'base',
    label: '功能开关',
    hint: '切换后自动保存，表单内容需单独保存',
    anchor: 'switches',
    forceCollapseWhenOff: false,
    defaultOpen: true,
  },
  {
    id: 'governance',
    label: '改写词表',
    hint: '死区词与同义词规则',
    anchor: 'dead-zone-table',
    forceCollapseWhenOff: true,
    defaultOpen: true,
  },
  {
    id: 'resilience',
    label: '容错重试',
    hint: '备用模型、触发轮次与重试上限',
    anchor: 'fallback-models',
    forceCollapseWhenOff: true,
    defaultOpen: true,
  },
  {
    id: 'preset',
    label: '预设与模板',
    hint: '自动匹配、固定预设与结构化模板',
    anchor: 'presets',
    forceCollapseWhenOff: false,
    defaultOpen: true,
  },
  {
    id: 'skills',
    label: '技能管理',
    hint: '目录、注入上限、导入与扫描',
    anchor: 'skill-dir',
    forceCollapseWhenOff: true,
    defaultOpen: true,
  },
  {
    id: 'advanced',
    label: '高级设置',
    hint: '归一化、降档、失败判定与配置文件',
    anchor: 'advanced',
    forceCollapseWhenOff: true,
    defaultOpen: true,
  },
  {
    id: 'summary',
    label: '当前生效项',
    hint: '点击条目查看对应配置',
    anchor: 'active-summary',
    forceCollapseWhenOff: false,
    defaultOpen: true,
  },
  {
    id: 'stats',
    label: '统计',
    hint: '命中与失败计数（只读）',
    anchor: 'stats',
    forceCollapseWhenOff: false,
    defaultOpen: true,
  },
  {
    id: 'preview',
    label: '改写预览',
    hint: '仅预览，不发送上游请求或写入统计',
    anchor: 'preview',
    forceCollapseWhenOff: false,
    defaultOpen: true,
  },
];

/** 折叠状态的 localStorage 键（存的是**收起**的组，这样新增组默认展开）。 */
export const PURGE_GROUPS_KEY = 'aigx.purge.groups.collapsed';

/** 总开关关闭时强制收起的组（`preset` 刻意不在其中，见文件头）。 */
export const FORCED_COLLAPSE_WHEN_OFF: readonly PurgeGroupId[] = PURGE_GROUPS
  .filter((group) => group.forceCollapseWhenOff)
  .map((group) => group.id);

/**
 * 锚点 → 组（`focusFixTarget` 跳转前必须先展开目标组，否则跳到折叠区等于跳到空处）。
 *
 * **每个 `data-purge-fix` 值都必须在这里登记**：漏一条的后果不是报错，而是
 * 「点『怎么修』跳过去了，但那一组还是收起的」——看起来像按钮点了没用。
 * 判据由 `purge-sections.test.ts` 的「锚点全覆盖」一条钉住（它直接扫页面源码里
 * 的 `data-purge-fix="..."` 字面量）。
 */
const ANCHOR_GROUP: Record<string, PurgeGroupId> = {
  stats: 'stats',
  coverage: 'stats',
  'active-summary': 'summary',
  switches: 'base',
  presets: 'preset',
  'auto-preset-id': 'preset',
  'auto-preset-position': 'preset',
  'dead-zone-table': 'governance',
  'synonym-table': 'governance',
  templates: 'preset',
  'normalize-prefixes': 'advanced',
  'reasoning-floor': 'advanced',
  'fallback-models': 'resilience',
  'fallback-attempts': 'resilience',
  'reasoning-prefix-chars': 'resilience',
  'skill-dir': 'skills',
  'skill-snapshot': 'skills',
  'skill-import': 'skills',
  preview: 'preview',
  advanced: 'advanced',
};

export function groupForAnchor(anchor: string): PurgeGroupId | null {
  return ANCHOR_GROUP[anchor] ?? null;
}

/** 默认折叠集合（= 未持久化时的那一份）。 */
export function defaultCollapsed(): PurgeGroupId[] {
  return PURGE_GROUPS.filter((group) => !group.defaultOpen).map((group) => group.id);
}

/**
 * 读回落盘的分组状态。
 *
 * 容错口径与 `readPresetFilter` 一致：坏 JSON / 非字符串元素 / 未知组 id 一律忽略，
 * 未知 id 不报错也不保留（组改名后旧键只会越积越多，且折叠状态会「复活」到新组上）。
 */
export function readCollapsedGroups(get: (key: string) => string | null): PurgeGroupId[] {
  const raw = get(PURGE_GROUPS_KEY);
  if (!raw) return defaultCollapsed();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultCollapsed();
  }
  if (!Array.isArray(parsed)) return defaultCollapsed();
  const known = new Set<string>(PURGE_GROUPS.map((group) => group.id));
  const ids = parsed.filter(
    (item): item is PurgeGroupId => typeof item === 'string' && known.has(item),
  );
  return [...new Set(ids)];
}

export function writeCollapsedGroups(
  ids: readonly PurgeGroupId[],
  set: (key: string, value: string) => void,
  remove: (key: string) => void,
): void {
  try {
    const uniq = [...new Set(ids)];
    if (uniq.length === 0) {
      remove(PURGE_GROUPS_KEY);
      return;
    }
    set(PURGE_GROUPS_KEY, JSON.stringify(uniq));
  } catch {
    // localStorage 满 / 禁用：静默。折叠状态是便利，不能反过来打断配配置
  }
}

/** 某组是否展开（受总开关强制收起影响）。 */
export function isGroupOpen(
  id: PurgeGroupId,
  collapsed: readonly PurgeGroupId[],
  enabled: boolean,
): boolean {
  if (!enabled && FORCED_COLLAPSE_WHEN_OFF.includes(id)) return false;
  return !collapsed.includes(id);
}

/**
 * 「N 项已启用」：按**数据面真实语义**数，不是数字段个数。
 *
 * 为什么按语义数：`dead_zone_rewrite` 开着但词表全部停用，实际是 0 生效；反过来
 * 词表有 3 条启用行但开关关着，也是 0。照着字段有没有填来数，会让折叠头显示
 * 「8 项已启用」而实际一条都不跑——这正是这次改版要消灭的错觉。
 */
export function groupItemCount(
  id: PurgeGroupId,
  settings: PurgeSettings,
  extra: { skills?: number } = {},
): number {
  const activeRules = (rules: PurgeSettings['rewrite_rules'] | undefined): number =>
    (rules ?? []).filter((rule) => rule.enabled !== false && rule.from.trim() !== '').length;

  switch (id) {
    case 'base':
      return settings.enabled ? 1 : 0;
    case 'preset': {
      let n = 0;
      if (settings.auto_preset) n += 1;
      if (settings.universal_fallback) n += 1;
      if ((settings.auto_preset_id ?? '').trim()) n += 1;
      return settings.enabled ? n : 0;
    }
    case 'governance': {
      if (!settings.enabled) return 0;
      let n = 0;
      if (settings.system_normalize) n += 1;
      if (settings.dead_zone_rewrite) n += activeRules(settings.rewrite_rules) > 0 ? 1 : 0;
      if (settings.synonym_enabled) n += activeRules(settings.synonym_pairs) > 0 ? 1 : 0;
      if (settings.structured_prompt) n += 1;
      if ((settings.normalize_strip_prefixes ?? []).length > 0) n += 1;
      return n;
    }
    case 'resilience': {
      if (!settings.enabled) return 0;
      let n = 0;
      if (settings.cross_source_fallback) {
        n += (settings.fallback_models ?? []).length > 0 ? 1 : 0;
      }
      if (settings.cross_source_fallback && settings.reasoning_stop !== false) n += 1;
      // 重试上限是「有效值」就算：它永远有值，只要总开关开着就参与
      n += 1;
      return n;
    }
    case 'skills': {
      if (!settings.enabled) return 0;
      let n = 0;
      if (settings.skill_inject) n += 1;
      if ((settings.skill_dir ?? '').trim()) n += 1;
      if ((extra.skills ?? 0) > 0) n += 1;
      return n;
    }
    case 'advanced': {
      if (!settings.enabled) return 0;
      let n = 0;
      if (settings.reduce_reasoning) n += 1;
      if ((settings.refusal_patterns ?? []).length > 0) n += 1;
      if ((settings.failure_filter_keywords ?? []).length > 0) n += 1;
      if ((settings.failure_empty_keywords ?? []).length > 0) n += 1;
      if ((settings.structured_suffix ?? '').trim()) n += 1;
      return n;
    }
    default:
      return 0;
  }
}

/**
 * 一行「当前状态」摘要（基础组顶部；总开关旁边必须能一眼看出「现在到底在不在治理」）。
 *
 * 只报**数据面会发生的三件事**：请求是否被改写、失败会不会重试、预设会不会前插。
 * 不报「有 N 个开关开着」——那是配置自述，不是行为。
 *
 * 返回**键**而不是拼好的中文句子：本页是双语界面，拼死的句子在英文界面里会
 * 突然冒出一段中文（`t()` 只翻译 key，不翻译调用方拼进来的参数）。
 */
export interface StatusChip {
  key: string;
  params?: Record<string, string | number>;
}

export interface BaseStatus {
  tone: 'on' | 'off' | 'partial';
  chips: StatusChip[];
}

export function baseStatus(settings: PurgeSettings): BaseStatus {
  if (!settings.enabled) {
    return { tone: 'off', chips: [{ key: '请求原样透传：不改写、不重试、不套预设' }] };
  }
  const rewrite: StatusChip[] = [];
  if (settings.system_normalize) rewrite.push({ key: '归一化' });
  if (settings.dead_zone_rewrite && (settings.rewrite_rules ?? []).some((r) => r.enabled !== false)) {
    rewrite.push({ key: '死区词' });
  }
  if (settings.synonym_enabled && (settings.synonym_pairs ?? []).some((r) => r.enabled !== false)) {
    rewrite.push({ key: '同义词' });
  }
  if (settings.structured_prompt) rewrite.push({ key: '结构化' });

  const retry: StatusChip =
    settings.retry_limit > 1
      ? { key: '重试 ≤ {{n}} 次', params: { n: settings.retry_limit } }
      : { key: '不重试' };
  const preset: StatusChip = settings.auto_preset
    ? settings.auto_preset_id?.trim()
      ? { key: '预设固定「{{id}}」', params: { id: settings.auto_preset_id.trim() } }
      : { key: '预设按模型匹配' }
    : { key: '不套预设' };

  return {
    tone: rewrite.length > 0 ? 'on' : 'partial',
    // 逐项各一枚 chip（不把几个 key 拼成一个中文句子：英文界面下那条会整段是中文）
    chips: [rewrite.length > 0 ? { key: '改写中' } : { key: '无改写' }, ...rewrite, retry, preset],
  };
}

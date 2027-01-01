// 破甲控制台的纯逻辑层：词表/配置/导出/预览 diff/统计文本等纯函数。
//
// 从 pages/PurgeConsole.tsx 抽出。这一层不碰 DOM、不碰 React 状态，
// 只做数据变换，因此可以直接单测、也可被其它页面复用。
// 依赖 DOM 或折叠状态的（如 focusFixTarget）仍留在组件里。
import type {
  PurgeRewriteRule,
  PurgeRuntime,
  PurgeSettings,
  PurgeStats,
  PurgeTemplate,
} from '../types';
import type { PurgeAiStorage } from './purge-ai-bridge';
import { sortWarningsBySeverity } from '../components/purge-health';

export type BoolKey =
  | 'enabled'
  | 'system_normalize'
  | 'dead_zone_rewrite'
  | 'synonym_enabled'
  | 'reduce_reasoning'
  | 'cross_source_fallback'
  | 'reasoning_stop'
  | 'skill_inject'
  | 'structured_prompt'
  | 'auto_preset'
  | 'universal_fallback';

export const SWITCHES: Array<{ key: BoolKey; label: string; desc: string }> = [
  {
    key: 'enabled',
    label: '破甲总开关',
    desc: '关闭后只做纯转发，不判定、不重试、不改写',
  },
  {
    key: 'system_normalize',
    label: 'system 归一化',
    desc: '合并连续 system、去重、折叠空行，功能性约束保留',
  },
  {
    key: 'dead_zone_rewrite',
    label: '死区词改写',
    desc: '按下方词表把易触发拒绝的措辞换成中性表述',
  },
  {
    key: 'synonym_enabled',
    label: '同义词替换',
    desc: '按同义词表把易触发拒绝的词换成语义相近的中性词（与死区词改写并列）',
  },
  {
    key: 'reduce_reasoning',
    label: '降思考',
    desc: '把 reasoning_effort 压到下限，防预算烧在思考上',
  },
  {
    key: 'cross_source_fallback',
    label: '异源递进',
    desc: '主模型重试到触发轮次仍失败时改用异源模型重新采样',
  },
  {
    key: 'reasoning_stop',
    label: '思考链早停',
    desc: '流式探测时，reasoning 前缀出现明确拒绝决策就提前中止当前流并交给异源递进（默认开）',
  },
  {
    key: 'skill_inject',
    label: '技能注入',
    desc: '命中关键词后把对应 SKILL.md 追加到 user 消息尾部',
  },
  {
    key: 'structured_prompt',
    label: '结构化提示',
    desc: '对每个文本请求追加格式指令；填了后缀或选了模板才生效，可能让简单或创作类回答变长',
  },
  {
    key: 'auto_preset',
    label: '按模型自动套用',
    desc: '请求发出前按模型找内置预设，命中就把正文原样前插到 system 提示词；名字对不上就不套',
  },
  {
    key: 'universal_fallback',
    label: '通用兜底',
    desc: '模型名和厂商都命中不了时，套用通用破甲词。关掉后这类模型一条都不套 —— 通用词约 6KB，会前插到该模型的每次请求上',
  },
];

/** 可编辑数字字段：输入态用字符串镜像（允许清空/半输入），保存时统一校验并夹取，杜绝 NaN */
export type NumKey =
  | 'skill_inject_limit'
  | 'fallback_trigger_attempt'
  | 'retry_limit'
  | 'reasoning_prefix_chars';

export const NUM_FIELDS: Array<{ key: NumKey; label: string; min: number; max: number }> = [
  { key: 'skill_inject_limit', label: '技能注入上限（字符）', min: 16, max: 20000 },
  { key: 'fallback_trigger_attempt', label: '异源触发轮次', min: 1, max: 32 },
  { key: 'retry_limit', label: '重试上限', min: 1, max: 32 },
  { key: 'reasoning_prefix_chars', label: '思考链早停窗口（字符）', min: 128, max: 8000 },
];

/**
 * 数字输入失焦时的即时校验与收敛（纯函数）。
 *
 * 现状缺口：输入框只在**保存时**统一 clamp，用户填 999 一路看着 999，点保存后
 * 数值变成 32 却没有任何说明——他会以为值丢了或者被谁改回去了。
 *
 * 返回 `corrected`（收敛后的字符串，``=不改动``）与 `reason`（提示文案 key 的
 * 参数，null=不需要提示）。空串与非数字不做处理：那是保存前的正常中间态，
 * 在失焦时就报错会打断输入。
 */
export function clampNumInput(
  field: { min: number; max: number; label: string },
  raw: string,
): { corrected: string; notice: { kind: 'clamped' | 'rounded'; value: number } | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { corrected: '', notice: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return { corrected: '', notice: null };
  const truncated = Math.trunc(parsed);
  const clamped = Math.min(field.max, Math.max(field.min, truncated));
  if (clamped !== parsed) {
    // 区分两种原因：整数值被范围收紧 vs 小数被截断（提示词要说准）
    const kind = truncated !== parsed ? 'rounded' : 'clamped';
    return { corrected: String(clamped), notice: { kind, value: clamped } };
  }
  return { corrected: trimmed, notice: null };
}

/**
 * 统计导出后的提示：有下界档时**说清楚哪几档不准**。
 *
 * CSV 里 `lower_bound` 只是一个 0/1 列——运维拿到表不知道它是「下界标记」，
 * 看到「近 1h 拒答 3 次」会当成精确值。事件环被覆盖后那几档只会**少算**，
 * 不会多算，这个方向必须说明。
 */
export function statsExportNote(windows: Array<{ label: string; truncated?: boolean }>): string | null {
  const truncated = windows.filter((w) => w.truncated).map((w) => w.label);
  if (truncated.length === 0) return null;
  return truncated.join(' / ');
}

// 后端契约保证有 `stats`，但**渲染函数体里直接解构它**是脆弱点：一旦这个字段
// 缺失/为 null，异常发生在区块边界**之外**，任何 SectionGuard 都救不了，整页只剩
// 「出错了」（实测）。派生阶段就用零值兜底，让页面能继续用。
export const EMPTY_STATS: PurgeStats = {
  responses: 0,
  retries: 0,
  early_success: 0,
  skill_hits: 0,
  refusals: 0,
  failure_refusal: 0,
  failure_empty: 0,
  failure_filter: 0,
  failure_other: 0,
  synonym_hits: 0,
  auto_preset_hits: 0,
};

/**
 * 重试率文案。`responses` 不是有效数字时给 `—`——否则会算出 `0.00`，
 * 把「没数据」显示成「0% 重试」，正好是最容易被误读的那个结论。
 */
export function retryRateText(responses: unknown, retries: unknown): string | null {
  if (typeof responses !== 'number' || !Number.isFinite(responses)) return null;
  if (typeof retries !== 'number' || !Number.isFinite(retries)) return null;
  return responses > 0 ? ((retries / responses) * 100).toFixed(2) : '0.00';
}

/** 缺 `runtime` 时的零值兜底（同 `EMPTY_STATS`：派生阶段解构崩了区块边界接不住）。 */
export const EMPTY_RUNTIME: PurgeRuntime = { pid: 0, uptime_secs: 0, upstream: '', inflight: 0 };

/** 缺 `settings` 时的零值兜底（只读参数区读的是服务端快照，不在区块边界内）。 */
export const EMPTY_SETTINGS_SNAPSHOT = {
  retry_limit: 0,
  fallback_trigger_attempt: 0,
  skill_inject_limit: 0,
  fallback_models: [] as string[],
};

/** 记录一次词表变更前的快照（供「撤销」用）。 */
export function undoSnapshot(
  kind: 'dead_zone' | 'synonym',
  rules: PurgeRewriteRule[],
  label: string,
): { kind: 'dead_zone' | 'synonym'; rules: PurgeRewriteRule[]; label: string } {
  // 浅拷贝数组即可：规则对象本身在编辑时是整对象替换（patchRule 用 map），
  // 不会就地改字段，所以旧数组里的对象引用是安全的
  return { kind, rules: [...rules], label };
}

/** 把快照应用回草稿的对应表（纯函数，便于测）。 */
export function applyUndo(
  draft: PurgeSettings,
  undo: { kind: 'dead_zone' | 'synonym'; rules: PurgeRewriteRule[] },
): PurgeSettings {
  return undo.kind === 'dead_zone'
    ? { ...draft, rewrite_rules: undo.rules }
    : { ...draft, synonym_pairs: undo.rules };
}

/** 一处超限的描述（保存前汇总用）。 */
export interface CapOverflow {
  key: string;
  label: string;
  n: number;
  cap: number;
}

/**
 * 汇总所有「后端会静默截断」的字段超限。
 *
 * 为什么集中一处：这些上限散在 6 个字段上（两张词表、异源模型、四处字符列表、
 * 模板表），各自只在自己输入框下显示一行红字，**都不阻止保存**——用户照点，
 * 后端 `normalize` 静默截断，事后才发现尾巴没了。集中汇总才能一次问清。
 */
export function collectCapOverflows(settings: {
  rewrite_rules: readonly unknown[];
  synonym_pairs: readonly unknown[];
  fallback_models: readonly unknown[];
  normalize_strip_prefixes: readonly unknown[];
  refusal_patterns?: readonly unknown[];
  failure_filter_keywords?: readonly unknown[];
  failure_empty_keywords?: readonly unknown[];
  structured_templates?: readonly unknown[];
}): CapOverflow[] {
  const checks: Array<[string, string, readonly unknown[] | undefined, number]> = [
    ['rewrite_rules', '死区词改写', settings.rewrite_rules, RULE_TABLE_CAP],
    ['synonym_pairs', '同义词', settings.synonym_pairs, RULE_TABLE_CAP],
    ['fallback_models', '异源模型', settings.fallback_models, FALLBACK_MODELS_CAP],
    ['normalize_strip_prefixes', 'system 剥离前缀', settings.normalize_strip_prefixes, LIST_CAP],
    ['refusal_patterns', '拒绝话术', settings.refusal_patterns ?? [], LIST_CAP],
    ['failure_filter_keywords', '失败关键词', settings.failure_filter_keywords ?? [], LIST_CAP],
    ['failure_empty_keywords', '空答关键词', settings.failure_empty_keywords ?? [], LIST_CAP],
    ['structured_templates', '结构化模板', settings.structured_templates ?? [], TEMPLATES_CAP],
  ];
  return checks
    .filter(([, , items, cap]) => (items?.length ?? 0) > cap)
    .map(([key, label, items, cap]) => ({ key, label, n: items?.length ?? 0, cap }));
}

/**
 * 统计会被后端**静默丢弃**的空原文行。
 *
 * 后端 `normalize` 对两张词表用 `filter_map`：`from` trim 后为空就直接剔除，
 * 不报错也不回传。用户点「添加规则」留了个空行再保存，那行会凭空消失——他会
 * 以为是界面丢了自己的输入。
 *
 * 只算空 `from`：`to` 为空是**有效语义**（= 把这个词从消息里删掉），后端也保留。
 */
export function countEmptyFromRules(settings: {
  rewrite_rules: ReadonlyArray<{ from?: string; to?: string }>;
  synonym_pairs: ReadonlyArray<{ from?: string; to?: string }>;
}): { deadZone: number; synonym: number } {
  const count = (rules: ReadonlyArray<{ from?: string }>): number =>
    rules.filter((rule) => (rule.from ?? '').trim() === '').length;
  return { deadZone: count(settings.rewrite_rules), synonym: count(settings.synonym_pairs) };
}

/**
 * 整张词表 → 纯文本（Tab 分隔、一行一条）。
 *
 * 为什么用 Tab 而不是 CSV：`parseBatchRules` 认 Tab 作为分隔符，所以这份文本能
 * **直接粘进另一张表的「批量粘贴」**，也能直接粘进 Excel 两列。用它做表间搬运，
 * 比「导出文件 → 再导入」少两步。
 */
export function rulesToText(rules: ReadonlyArray<{ from: string; to: string }>): string {
  return rules.map((rule) => `${rule.from}\t${rule.to}`).join('\n');
}

/**
 * 词表按关键词过滤（大小写不敏感，同时匹配原文与改写）。
 *
 * **保留原始下标**：过滤只是「看不看得到」，行内的编辑/删除/启停仍要写到
 * 真实位置。用过滤后的下标去 patch 会把改动写到别的行上——这是列表过滤最
 * 常见的错。
 */
export function filterRules<T extends { from: string; to: string }>(
  rules: readonly T[],
  keyword: string,
): Array<{ rule: T; index: number }> {
  const needle = keyword.trim().toLowerCase();
  const indexed = rules.map((rule, index) => ({ rule, index }));
  if (!needle) return indexed;
  return indexed.filter(
    (item) =>
      item.rule.from.toLowerCase().includes(needle) ||
      item.rule.to.toLowerCase().includes(needle),
  );
}

/**
 * 标记「整理时会被删掉」的行（空原文 / 空改写 / 原文重复）。
 *
 * 为什么要有它：`tidyRules` 一套就删，用户**看不到删之前长什么样**——只能先按
 * 「整理」再后悔。有了标记+筛选，就能在动手前逐条看过再决定。
 *
 * 判据与 `tidyRules` 必须一致（重复按 trim+小写比较、空值按 trim 后为空），
 * 否则「高亮的」与「真被删的」不是同一批，比不标更误导。
 */
export function ruleIssues<T extends { from: string; to: string }>(
  rules: readonly T[],
): Array<{ index: number; reason: 'emptyFrom' | 'emptyTo' | 'duplicate' }> {
  const seen = new Map<string, number>();
  const issues: Array<{ index: number; reason: 'emptyFrom' | 'emptyTo' | 'duplicate' }> = [];
  rules.forEach((rule, index) => {
    const from = rule.from.trim();
    if (!from) {
      issues.push({ index, reason: 'emptyFrom' });
      return;
    }
    if (!rule.to.trim()) {
      issues.push({ index, reason: 'emptyTo' });
      return;
    }
    const key = from.toLowerCase();
    const first = seen.get(key);
    if (first !== undefined) {
      // 只标后面那条：tidyRules 保留最早一条
      issues.push({ index, reason: 'duplicate' });
      return;
    }
    seen.set(key, index);
  });
  return issues;
}

/** 「上次运行」档的说明文案（时间 + 那次进程活了多久）。 */
export function lastRunNote(
  snapshot: { saved_at: number; uptime_secs: number } | null | undefined,
  tr: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (!snapshot || !snapshot.saved_at) {
    // 没有快照时**说明为什么空**，而不是让用户面对一排 0 猜「是没数据还是真没流量」
    return tr('本进程还没关机过，所以没有「上次运行」快照。');
  }
  const when = new Date(snapshot.saved_at * 1000).toLocaleString();
  const secs = snapshot.uptime_secs;
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const span = hours > 0 ? tr('{{h}} 小时 {{m}} 分', { h: hours, m: mins }) : tr('{{m}} 分钟', { m: mins });
  return tr('上次运行快照：{{when}}（那次进程运行了 {{span}}）', { when, span });
}

/**
 * 单行的提示文案（优先级：空原文 > 空改写 > 原文重复）。
 *
 * 为什么空值必须排在重复前面：空 `from` 在重复检测里也会命中（多个空行互为重复），
 * 若按重复报，用户看到的是「与其他行的原文重复」——而真正的问题是**没填**。
 * 报错原因错了，修法也就错了。
 *
 * 空 `to` 的语义要**说准**：保存时后端保留它（= 把这个词从消息里删掉），但「整理」
 * 会把这类行删掉。两件事不同，混着说会让人以为保存也会丢。
 */
export function ruleRowHint(
  rule: { from: string; to: string },
  isDuplicate: boolean,
  tr: (key: string) => string,
): string | undefined {
  if (!rule.from.trim()) return tr('原文未填：保存时会被丢弃');
  if (!rule.to.trim()) {
    return tr('改写为空：保存后该词会从消息里删掉（「整理」会把这类行删除）');
  }
  if (isDuplicate) {
    return tr('与其他行的原文重复：改写按表序执行，只有最靠前的那条会真正生效');
  }
  return undefined;
}

/** 交换第 index 与第 index+delta 条规则（越界时原样返回）。 */
export function swapRules<T>(rules: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || index >= rules.length || target < 0 || target >= rules.length) {
    return [...rules];
  }
  const next = [...rules];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/**
 * 把指定下标的行停用（而不是删除）。
 *
 * 「异常行」多是空原文/空改写/重复：直接删是不可逆的，而**停用**既让它们不再参与
 * 改写，又保留了用户可能想回填的内容。批量操作要给这个中间档，而不是只有「整理掉」。
 */
export function disableRulesAt<T extends { enabled?: boolean }>(
  rules: readonly T[],
  indices: ReadonlySet<number>,
): T[] {
  return rules.map((rule, index) =>
    indices.has(index) ? { ...rule, enabled: false } : rule,
  );
}

/**
 * 覆盖同名技能的确认（抽出来便于单测与复用文案）。
 *
 * `ask` 必须显式注入：UI 层传 ConfirmDialog 驱动的同步判据「弹窗已打开=true」，
 * 测试传断言桩。不再默认 `window.confirm`——原生 confirm 在 iframe / Electron
 * 容器里可能静默失败，统一走组件弹窗（见 ConfirmDialog 注释）。
 */
export function confirmSkillOverwrite(
  id: string,
  ask: (message: string) => boolean,
  tr: (key: string, params?: Record<string, string>) => string = (key) => key,
): boolean {
  return ask(skillOverwriteMessage(id, tr));
}

/** 「覆盖同名技能」的确认文案（唯一来源）。confirmSkillOverwrite 与调用方共用，
 * 避免「弹窗文案在这里写一遍、函数里又写一遍」的双份漂移。 */
export function skillOverwriteMessage(
  id: string,
  tr: (key: string, params?: Record<string, string>) => string = (key) => key,
): string {
  return tr('技能目录里已有同名技能「{{id}}」，继续写入会覆盖它的 SKILL.md。继续？', { id });
}

/**
 * 导入前要确认的「将被覆盖的未保存改动」。
 *
 * 与编辑页的变更明细使用同一口径，避免遗漏仅修改正文的草稿。
 * 返回空数组 = 无需确认（没改动，或根本没有草稿）；否则返回差异项供文案使用。
 */
export function importOverwriteItems(
  saved: PurgeSettings | null | undefined,
  draft: PurgeSettings | null | undefined,
  dirty: boolean,
): SettingsDiffItem[] {
  if (!dirty || !saved || !draft) return [];
  return diffSettings(saved, draft, 'editor');
}

/** 布尔字段名（与 `SWITCHES` 同源的名字集合，导入时用来规范化）。 */
const BOOLEAN_FIELDS = [
  'enabled',
  'system_normalize',
  'dead_zone_rewrite',
  'synonym_enabled',
  'reduce_reasoning',
  'cross_source_fallback',
  'reasoning_stop',
  'skill_inject',
  'structured_prompt',
  'auto_preset',
] as const;

/**
 * 把布尔字段里的「非布尔值」规范化成明确布尔。
 *
 * 为什么必须显式做：界面用 `Boolean(draft[key])` 求值，而 **`Boolean('false')` 是
 * `true`**（非空字符串恒真）。导入一个 `enabled: "false"` 会显示成**开启**，与用户
 * 的理解相反，而且保存时后端反序列化会直接失败。靠隐式转换等于把错误藏起来。
 *
 * 认定规则（只认明确表示真值的写法，其余一律 false —— 宁关不开）：
 * `true` / `1` / `'true'` / `'1'` / `'yes'` / `'on'`（大小写与首尾空白忽略）。
 */
export function normalizeBooleanFields<T extends Record<string, unknown>>(settings: T): T {
  const truthy = new Set(['true', '1', 'yes', 'on']);
  const next: Record<string, unknown> = { ...settings };
  for (const key of BOOLEAN_FIELDS) {
    const value = next[key];
    if (value === undefined || typeof value === 'boolean') continue;
    if (typeof value === 'string') {
      next[key] = truthy.has(value.trim().toLowerCase());
    } else if (typeof value === 'number') {
      next[key] = value === 1;
    } else {
      next[key] = false;
    }
  }
  return next as T;
}

/**
 * 导出文件的元信息（不含业务配置）。
 *
 * 为什么需要：多环境迁移时对方拿到一个 `aigx-purge-config-2026-11-25.json`，
 * 只能从文件名猜新旧。写进去导出的**绝对时刻**与**网关身份**（PID/上游），
 * 让「这份是从哪台的什么时候导的」有据可查。导入时**不校验也不使用**这些字段
 * —— 它们只是线索，旧文件没有也照常导入。
 */
export interface PurgeExportMeta {
  exported_at: string;
  pid: number;
  upstream: string;
}

export function buildConfigExport(
  settings: PurgeSettings,
  meta: PurgeExportMeta,
): string {
  return JSON.stringify({ version: 1, exported_at: meta.exported_at, runtime: { pid: meta.pid, upstream: meta.upstream }, settings }, null, 2) + '\n';
}

/** 「配了但没启用」的一条（纯数据，供 UI 列出与单测） */
export interface ConfiguredButOff {
  /** 稳定机器码（测试与 i18n 都按它对齐） */
  code: string;
  /** 该开关的中文名（i18n key 与中文同形） */
  label: string;
  /** 被白配的条目数（词表按行数、模型按个数、模板按个数） */
  count: number;
  /** 跳转锚点（复用 `focusFixTarget`） */
  anchor: string;
}

/**
 * 列出「配置了内容、但对应开关是关的」的项。
 *
 * 为什么要统一做：后端每条治理都是 `if <switch> { … }`，关着就整块不跑；而界面上
 * 这些配置照常可见可编辑，用户很容易以为在生效。上一轮只给两张词表加了提示，
 * 同类还有 5 处——逐个加提示会让信息分散，玩家得自己一处处找。
 *
 * 顺序固定（词表 → 交叉递进 → 技能 → 模板 → 自动套用 → 降思考），便于比对与快照。
 */
export function configuredButOff(settings: PurgeSettings): ConfiguredButOff[] {
  const items: ConfiguredButOff[] = [];
  const rules = settings.rewrite_rules ?? [];
  if (!settings.dead_zone_rewrite && rules.length > 0) {
    items.push({
      code: 'dead_zone_off_with_rules',
      label: '死区词改写',
      count: rules.length,
      anchor: 'dead-zone-table',
    });
  }
  const synonyms = settings.synonym_pairs ?? [];
  if (!settings.synonym_enabled && synonyms.length > 0) {
    items.push({
      code: 'synonym_off_with_pairs',
      label: '同义词替换',
      count: synonyms.length,
      anchor: 'synonym-table',
    });
  }
  const models = settings.fallback_models ?? [];
  if (!settings.cross_source_fallback && models.length > 0) {
    items.push({
      code: 'fallback_off_with_models',
      label: '异源递进',
      count: models.length,
      anchor: 'switches',
    });
  }
  // 技能注入：`skill_keywords` 在技能快照里、不在 settings 中，所以这里只看目录
  // ——目录配了就等于「用户打算用这个功能」。
  const skillDir = (settings.skill_dir ?? '').trim();
  if (!settings.skill_inject && skillDir) {
    items.push({
      code: 'skill_inject_off',
      label: '技能注入',
      count: 1,
      anchor: 'skill-dir',
    });
  }
  const templates = settings.structured_templates ?? [];
  const suffix = (settings.structured_suffix ?? '').trim();
  if (!settings.structured_prompt && (templates.length > 0 || suffix)) {
    items.push({
      code: 'structured_off',
      label: '结构化提示',
      count: templates.length,
      anchor: 'templates',
    });
  }
  const presetId = (settings.auto_preset_id ?? '').trim();
  if (!settings.auto_preset && presetId) {
    items.push({
      code: 'auto_preset_off',
      label: '按模型自动套用',
      count: 1,
      anchor: 'presets',
    });
  }
  if (!settings.reduce_reasoning && (settings.reasoning_floor ?? 'low') !== 'low') {
    items.push({
      code: 'reduce_reasoning_off',
      label: '降思考',
      count: 1,
      anchor: 'switches',
    });
  }
  return items;
}

/**
 * 生效项 + 白配项 → 一份可粘贴的纯文本。
 *
 * 为什么要把白配项也带上：这份文本是**给别人看的**（贴工单、贴群聊）。只列生效项
 * 会让读的人以为「没列出来的都没配」；而实际上「配了但开关关着」同样是关键信息
 * ——否则对方照着这份清单以为某策略在跑。
 */
export function summaryTextWithOff(
  active: ActiveItem[],
  off: ConfiguredButOff[],
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  const lines = [translate('## 正在生效'), ...active.map((item) => `- ${translate(item.key, item.params)}`)];
  if (off.length > 0) {
    lines.push(
      '',
      translate('## 配了但没启用（开关关着，不会生效）'),
      ...off.map(
        (item) =>
          `- ${translate('{{label}}（{{count}} 项）', {
            label: translate(item.label),
            count: item.count,
          })}`,
      ),
    );
  }
  return lines.join('\n');
}

/**
 * 导出 CSV 的列说明（供界面展示与单测）。
 *
 * 为什么需要：导出的文件是**发给别人的**（汇报、贴工单），而列名是 `responses` /
 * `lower_bound` 这类机器名，拿到文件的人看不出「早期收敛」和「提前收敛」的差别，
 * 也不知道 `lower_bound` 是干什么的。此前界面上完全没有这份对照。
 *
 * 与后端 `STATS_CSV_COLUMNS` 一一对应、顺序一致；缺一列或改顺序会被单测抓到。
 */
export const STATS_CSV_HELP: Array<{ column: string; label: string }> = [
  { column: 'window', label: '时间窗档位（全程 / 1 小时 / 24 小时 / 上次运行）' },
  { column: 'responses', label: '响应总数' },
  { column: 'retries', label: '重试次数' },
  { column: 'early_success', label: '提前收敛（重试前就成功）' },
  { column: 'skill_hits', label: '技能命中' },
  { column: 'refusals', label: '拒绝总数' },
  { column: 'failure_refusal', label: '其中：模型拒绝' },
  { column: 'failure_empty', label: '其中：空答' },
  { column: 'failure_filter', label: '其中：被过滤' },
  { column: 'failure_other', label: '其中：其它' },
  { column: 'synonym_hits', label: '同义词命中' },
  { column: 'auto_preset_hits', label: '自动套用预设命中' },
  { column: 'lower_bound', label: '1 = 该档是下界估计（事件环被覆盖，只会少算）' },
];

/**
 * 把「被丢掉的行」说成人话（纯函数，便于单测）。
 *
 * 只报行号不报原文：原文可能很长（整行规则），塞进 toast 会挤掉关键信息；行号足够
 * 让人回到输入框定位。超过 5 行时只列前 5 个行号——**报「共 N 行」比列全更重要**，
 * 列全反而让 toast 看不出结构。
 */
export function batchDropNote(
  dropped: Array<{ line: number; reason: 'no-separator' | 'duplicate' }>,
  tr: (key: string, params?: Record<string, string | number>) => string,
): string | null {
  if (dropped.length === 0) return null;
  const noSep = dropped.filter((d) => d.reason === 'no-separator');
  const dup = dropped.filter((d) => d.reason === 'duplicate');
  const parts: string[] = [];
  const lineList = (items: typeof dropped): string => {
    const shown = items.slice(0, 5).map((d) => d.line).join('、');
    return items.length > 5 ? `${shown}…` : shown;
  };
  if (noSep.length > 0) {
    parts.push(tr('{{n}} 行缺少分隔符（第 {{lines}} 行）', { n: noSep.length, lines: lineList(noSep) }));
  }
  if (dup.length > 0) {
    parts.push(tr('{{n}} 行重复（第 {{lines}} 行）', { n: dup.length, lines: lineList(dup) }));
  }
  return parts.join('；');
}

/** 严重级 → 徽标文案（i18n key 与中文同形）。
 *
 * **已搬到 `components/purge-health.tsx`**（同一份映射，供体检面板用）：体检面板
 * 现在是独立组件，徽标文案在组件内部读；页面这份改由 re-export 保持对外口径。
 */
export { SEVERITY_LABEL } from '../components/purge-health';

/**
 * 体检告警按严重级排序（Error → Warn → Info，同级保持后端原序）。
 *
 * **实现已搬到 `components/purge-health.tsx`**（同一个函数，同一份判据）：体检面板
 * 现在是一个独立组件，排序要在组件内部做；页面这份只做 re-export，给单测与既有
 * 调用点保持导入路径不变（`PurgeConsole.test.ts` 直接 `from './PurgeConsole'`）。
 */
export { sortWarningsBySeverity };

/** 词表整理结论（`active` = 原表，`kept` = 整理后）。 */
export interface RulesTidyResult {
  kept: PurgeRewriteRule[];
  /** 原文为空被删的条数 */
  droppedEmptyFrom: number;
  /** 改写为空被删的条数 */
  droppedEmptyTo: number;
  /** 原文重复被删的条数（保留最早出现的一条） */
  droppedDuplicate: number;
}

/**
 * 整理词表：删空原文 / 删空改写 / 原文去重（保留最早）。
 *
 * 为什么需要：`from` 为空的行后端 `normalize` 会丢，`to` 为空等于「删掉这个词」
 * ——两者都不会报错，长表里越积越多；重复原文更是保存后只留最早一条，界面
 * 上却还列着。这里做一次显式整理，并**如实报出每类删了几条**（不静默）。
 *
 * 判定口径与后端保持一致：`from` 比较用 trim + 小写（后端 `rule.from.trim()`，
 * 前端 `dupHint` 也用 `toLowerCase()`），避免「界面说不重复、保存后被合并」。
 */
export function tidyRules(rules: PurgeRewriteRule[]): RulesTidyResult {
  const seen = new Set<string>();
  const kept: PurgeRewriteRule[] = [];
  let droppedEmptyFrom = 0;
  let droppedEmptyTo = 0;
  let droppedDuplicate = 0;
  for (const rule of rules) {
    const from = rule.from.trim();
    if (!from) {
      droppedEmptyFrom += 1;
      continue;
    }
    if (!rule.to.trim()) {
      droppedEmptyTo += 1;
      continue;
    }
    const key = from.toLowerCase();
    if (seen.has(key)) {
      droppedDuplicate += 1;
      continue;
    }
    seen.add(key);
    kept.push(rule);
  }
  return { kept, droppedEmptyFrom, droppedEmptyTo, droppedDuplicate };
}

/** 词表整理结论的可读摘要（0 项时返回 null，调用方据此决定是否提示）。 */
export function tidySummary(result: RulesTidyResult): {
  removed: number;
  parts: { emptyFrom: number; emptyTo: number; duplicate: number };
} {
  const removed =
    result.droppedEmptyFrom + result.droppedEmptyTo + result.droppedDuplicate;
  return {
    removed,
    parts: {
      emptyFrom: result.droppedEmptyFrom,
      emptyTo: result.droppedEmptyTo,
      duplicate: result.droppedDuplicate,
    },
  };
}

/** 配置项对比结论的一行：`key` 是 i18n 文案，`params` 插值。 */
export interface SettingsDiffItem {
  key: string;
  params?: Record<string, string | number>;
  booleanChange?: boolean;
}

/**
 * 对比「已保存」与「草稿」，列出改了什么（纯函数）。
 *
 * 为什么需要：破甲有 10 个开关 + 两张词表 + 模板/预设/技能，改完十几项之后
 * 「我到底动了哪些」靠记忆；`dirty` 只告诉你有改动，不告诉你是哪几项。
 *
 * editor 模式供编辑页列出未保存内容与放弃确认，只报变动项，不展开规则和模板正文。
 * 默认的汇总模式保留已有口径：
 * - 两张词表按「条数 + 启用行数」报（改一行的 to 也要能看出来 → 再加 `sha` 式
 *   全量比较不现实，改为「条数或启用数变化」才报）
 * - 模板按名称集合比较（改名/增删都算变化）
 * - `fallback_models` 按数组内容比较
 */
export function diffSettings(
  saved: PurgeSettings,
  draft: PurgeSettings,
  mode: 'summary' | 'editor' = 'summary',
): SettingsDiffItem[] {
  // 加载时仅草稿做过数组归一化，旧版服务端的快照也须按相同口径对比。
  saved = normalizeSettingsArrays(saved);
  draft = normalizeSettingsArrays(draft);
  const items: SettingsDiffItem[] = [];
  const bools: Array<[keyof PurgeSettings, string]> = [
    ['enabled', '总开关'],
    ['system_normalize', 'system 归一化'],
    ['dead_zone_rewrite', '死区词改写'],
    ['synonym_enabled', '同义词替换'],
    ['reduce_reasoning', '降思考'],
    ['cross_source_fallback', '异源递进'],
    ['reasoning_stop', '思考链早停'],
    ['skill_inject', '技能注入'],
    ['structured_prompt', '结构化提示'],
    ['auto_preset', '按模型套预设'],
  ];
  if (mode === 'editor') bools.push(['universal_fallback', '通用兜底']);
  for (const [field, label] of bools) {
    if (Boolean(saved[field]) !== Boolean(draft[field])) {
      items.push({
        booleanChange: true,
        key: '{{label}}：{{from}} → {{to}}',
        params: {
          label,
          from: saved[field] ? '开' : '关',
          to: draft[field] ? '开' : '关',
        },
      });
    }
  }

  const nums: Array<[keyof PurgeSettings, string]> = [
    ['retry_limit', '重试上限'],
    ['fallback_trigger_attempt', '异源触发轮次'],
    ['skill_inject_limit', '技能注入上限'],
    ['reasoning_prefix_chars', '思考链早停窗口'],
  ];
  for (const [field, label] of nums) {
    if (saved[field] !== draft[field]) {
      items.push({
        key: '{{label}}：{{from}} → {{to}}',
        params: { label, from: String(saved[field]), to: String(draft[field]) },
      });
    }
  }

  const strs: Array<[keyof PurgeSettings, string]> = [
    ['reasoning_floor', '降档目标'],
    ['skill_dir', '技能目录'],
    ['active_template', '启用模板'],
    ['auto_preset_id', '固定预设 id'],
    ['auto_preset_position', '预设注入位置'],
    ['upstream_label', '上游标签'],
  ];
  for (const [field, label] of strs) {
    if (saved[field] !== draft[field]) {
      items.push({
        key: '{{label}}：{{from}} → {{to}}',
        params: {
          label,
          from: String(saved[field] || '—'),
          to: String(draft[field] || '—'),
        },
      });
    }
  }

  // 词表优先报计数，同数量下的编辑与调序仅在编辑页提示。
  const tables: Array<[keyof PurgeSettings, string]> = [
    ['rewrite_rules', '死区词表'],
    ['synonym_pairs', '同义词表'],
  ];
  for (const [field, label] of tables) {
    const before = (saved[field] as PurgeRewriteRule[] | undefined) ?? [];
    const after = (draft[field] as PurgeRewriteRule[] | undefined) ?? [];
    const enabledOf = (rules: PurgeRewriteRule[]): number =>
      rules.filter((rule) => rule.enabled !== false).length;
    if (before.length !== after.length || enabledOf(before) !== enabledOf(after)) {
      items.push({
        key: '{{label}}：{{fromN}} 条（{{fromE}} 启用）→ {{toN}} 条（{{toE}} 启用）',
        params: {
          label,
          fromN: before.length,
          fromE: enabledOf(before),
          toN: after.length,
          toE: enabledOf(after),
        },
      });
    } else if (mode === 'editor' && before !== after && before.some((row, index) => {
      const next = after[index];
      return row.from !== next.from || row.to !== next.to || (row.enabled ?? true) !== (next.enabled ?? true);
    })) {
      items.push({ key: field === 'rewrite_rules' ? '死区词表已修改' : '同义词表已修改' });
    }
  }

  // 模板：按名称集合比较（改名 / 增删都算变化）
  const namesOf = (templates: Array<{ name: string }> | undefined): string =>
    (templates ?? [])
      .map((tpl) => tpl.name.trim())
      .filter(Boolean)
      .sort()
      .join('|');
  const beforeTemplates = saved.structured_templates ?? [];
  const afterTemplates = draft.structured_templates ?? [];
  const templatesEdited = mode === 'editor'
    ? beforeTemplates.length !== afterTemplates.length || beforeTemplates.some((tpl, i) =>
        tpl.name !== afterTemplates[i].name || tpl.text !== afterTemplates[i].text,
      )
    : namesOf(beforeTemplates) !== namesOf(afterTemplates);
  if (templatesEdited) {
    items.push({
      key: '结构化模板组发生变化（当前 {{n}} 个）',
      params: { n: (draft.structured_templates ?? []).length },
    });
  }

  if (mode === 'editor') {
    const lists = [
      ['normalize_strip_prefixes', '剥离前缀已修改'],
      ['refusal_patterns', '拒绝话术词表已修改'],
      ['failure_filter_keywords', '内容过滤关键词已修改'],
      ['failure_empty_keywords', '空答关键词已修改'],
    ] as const;
    for (const [field, key] of lists) {
      const before = Array.isArray(saved[field]) ? saved[field] : [];
      const after = Array.isArray(draft[field]) ? draft[field] : [];
      if (before.length !== after.length || before.some((value, i) => value !== after[i])) {
        items.push({ key });
      }
    }
    if (saved.structured_suffix !== draft.structured_suffix) {
      items.push({ key: '结构化输出后缀已修改' });
    }
  }

  // 异源模型：逐个比较（用户最关心「换了哪个模型」）
  const beforeModels = (saved.fallback_models ?? []).join(',');
  const afterModels = (draft.fallback_models ?? []).join(',');
  if (beforeModels !== afterModels) {
    items.push({
      key: '异源模型：{{from}} → {{to}}',
      params: {
        from: beforeModels || '—',
        to: afterModels || '—',
      },
    });
  }

  return items;
}

/** 最近用过的预设 id（最多 5 条）。 */
export const PRESET_RECENT_KEY = 'aigx.purge.presetRecent';
export const PRESET_RECENT_MAX = 5;

/**
 * 读「最近用过」的预设 id。
 *
 * 为什么值得存：预设库有 50+ 条，实际在用的就那么几条；每次翻页都在长列表里
 * 重新找。这里只做**标记**（条目上挂「最近用过」），不改筛选也不改分页——
 * 改筛选会与后端分页冲突（后端不认识这份 id 表，`total` 与翻页都会错）。
 */
export function readRecentPresets(get: (k: string) => string | null): string[] {
  try {
    const raw = JSON.parse(get(PRESET_RECENT_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, PRESET_RECENT_MAX);
  } catch {
    return [];
  }
}

/** 记一次使用：去重置顶、截到上限、空表时移除键。 */
export function noteRecentPreset(
  prev: string[],
  id: string,
  set: (k: string, v: string) => void,
  remove: (k: string) => void,
): string[] {
  const next = [id, ...prev.filter((x) => x !== id)].slice(0, PRESET_RECENT_MAX);
  try {
    if (next.length === 0) remove(PRESET_RECENT_KEY);
    else set(PRESET_RECENT_KEY, JSON.stringify(next));
  } catch {
    // localStorage 满/禁用：静默，标记只是便利
  }
  return next;
}

/** 命中片段：`before`/`after` 是上下文，`hit` 是原文里那一段（保留原大小写）。 */
export interface BodySnippet {
  before: string;
  hit: string;
  after: string;
}

/**
 * 在正文里定位检索词，取前后各 `radius` 个字符的上下文（纯函数）。
 *
 * 为什么需要：列表标了「正文命中」之后，用户还得展开正文自己找那一处——预设
 * 正文动辄 20KB。这里直接给出命中片段，展开即可看到。
 *
 * 大小写不敏感定位（与后端 `matches` 同口径），但**返回原文切片**：正文大小写
 * 是作者写的，展示时不该被改。
 */
export function findBodySnippet(
  body: string,
  needle: string,
  radius = 60,
): BodySnippet | null {
  const trimmed = needle.trim();
  if (!trimmed || !body) return null;
  const index = body.toLowerCase().indexOf(trimmed.toLowerCase());
  if (index < 0) return null;
  const start = Math.max(0, index - radius);
  const end = Math.min(body.length, index + trimmed.length + radius);
  return {
    before: (start > 0 ? '…' : '') + body.slice(start, index),
    hit: body.slice(index, index + trimmed.length),
    after: body.slice(index + trimmed.length, end) + (end < body.length ? '…' : ''),
  };
}

/**
 * 体检结果导出成纯文本（贴工单/群聊时用）。
 *
 * 按严重级分组输出，**同级保持原序**；无告警时给一行「已通过」——空串会让人
 * 以为复制失败，而「没有告警」本身就是结论。
 */
export function warningReportText(
  items: Array<{ message: string; severity?: string }>,
  translate: (key: string) => string,
): string {
  if (items.length === 0) return translate('配置体检通过：当前没有「开了但不生效」或自相矛盾的项目。');
  const groups: Array<{ severity: string; label: string }> = [
    { severity: 'error', label: '不生效' },
    { severity: 'warn', label: '需确认' },
    { severity: 'info', label: '提示' },
  ];
  const lines: string[] = [];
  for (const group of groups) {
    const hits = items.filter((item) => (item.severity ?? 'error') === group.severity);
    if (hits.length === 0) continue;
    lines.push(`## ${translate(group.label)}`);
    for (const hit of hits) lines.push(`- ${hit.message}`);
  }
  return lines.join('\n');
}

/**
 * 破甲现状快照（一次复制全部）：交接/报障时要的是「全景」，不是三个片段。
 *
 * 结构固定为四段（运行 → 生效项 → 体检 → 统计），每段都带标题，粘到工单里
 * 对方能按段读。**不做任何计算**：只用传进来的快照值，避免「复制出来的数和
 * 页面上显示的不一致」。
 */
export function snapshotReportText(input: {
  runtime: { pid: number; uptime_secs: number; upstream: string };
  activeItems: string[];
  warnings: Array<{ message: string; severity?: string }>;
  stats: Record<string, number>;
  baselineAt?: number;
  translate: (key: string) => string;
}): string {
  const { runtime, activeItems, warnings, stats, baselineAt, translate: tr } = input;
  const lines: string[] = [];

  lines.push(`## ${tr('运行')}`);
  lines.push(`- PID ${runtime.pid} · ${tr('已运行')} ${runtime.uptime_secs}s · ${tr('上游')} ${runtime.upstream || '—'}`);
  if (baselineAt) {
    lines.push(`- ${tr('统计基线')} ${new Date(baselineAt * 1000).toLocaleString()}`);
  }

  lines.push(`## ${tr('当前生效项')}`);
  if (activeItems.length === 0) lines.push(`- ${tr('（无）')}`);
  for (const item of activeItems) lines.push(`- ${item}`);

  lines.push(`## ${tr('配置体检')}`);
  if (warnings.length === 0) {
    lines.push(`- ${tr('通过：没有「开了但不生效」或自相矛盾的项目')}`);
  } else {
    for (const warning of warnings) {
      const level = warning.severity ?? 'error';
      lines.push(`- [${level}] ${warning.message}`);
    }
  }

  lines.push(`## ${tr('统计')}`);
  // 键序按后端 JSON 顺序（Object.entries 保序），不排序以免和页面卡片顺序对不上
  const entries = Object.entries(stats);
  if (entries.length === 0) lines.push(`- ${tr('（无）')}`);
  for (const [key, value] of entries) lines.push(`- ${key}: ${value}`);

  return lines.join('\n');
}

/** 批量粘贴解析结果：`rules` 可直接追加，`skipped` 是没能解析的行数。 */
export interface BatchParseResult {
  rules: PurgeRewriteRule[];
  skipped: number;
  /**
   * 被丢掉的行明细（`skipped` 的展开）。
   *
   * 为什么要有：`skipped` 只报「跳了 5 行」，用户粘 50 行时根本不知道是哪 5 行，
   * 只能自己一行行找。而**重复行原本连计数都不进**——它走了 `continue`，既不进
   * `rules` 也不进 `skipped`，属于彻底的静默丢弃（本模块反复踩的坑）。
   */
  dropped: Array<{ line: number; text: string; reason: 'no-separator' | 'duplicate' }>;
}

/**
 * 批量粘贴解析：一行一条 `原文 <分隔符> 改写`。
 *
 * 为什么要它：真实词表动辄几十条，界面上只能一条条点「添加规则」手填——这是
 * 破甲页最耗时的操作，而用户手上通常已经有 Excel / 文档里的两列表。
 *
 * 认的分隔符按优先级：**Tab**（从 Excel 直接粘贴就是这个）、`->`、`=>`、`→`、
 * 全角箭头 `⇒`。**不认逗号**：改写内容本身常含中英文逗号（「好的，」「, then」），
 * 拿它当分隔符会把一条规则劈成两半，比不识别更坏。
 *
 * 空行跳过（不计入 skipped）；分不出两段的行计入 skipped，让调用方如实回报。
 * 与现有规则 `from` 重复（trim + 忽略大小写）的行**丢弃**——重复项在词表里
 * 没有额外作用，却会让「整理」时又要删一遍。
 */
export function parseBatchRules(
  text: string,
  existing: PurgeRewriteRule[] = [],
): BatchParseResult {
  const SEPARATORS = ['\t', '->', '=>', '→', '⇒'];
  const seen = new Set(existing.map((rule) => rule.from.trim().toLowerCase()));
  const rules: PurgeRewriteRule[] = [];
  let skipped = 0;
  const dropped: BatchParseResult['dropped'] = [];

  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    // 表头行（「原文 / 改写」这类）没有分隔符，会自然落进 skipped——不特殊处理，
    // 免得把真实规则「坏->坏」误判成表头
    let from = '';
    let to = '';
    const separator = SEPARATORS.find((sep) => line.includes(sep));
    if (separator) {
      const at = line.indexOf(separator);
      from = line.slice(0, at).trim();
      to = line.slice(at + separator.length).trim();
    }
    if (!from || !to) {
      skipped += 1;
      dropped.push({ line: index + 1, text: line, reason: 'no-separator' });
      continue;
    }
    const key = from.toLowerCase();
    if (seen.has(key)) {
      // 重复行**必须报出来**：原先这里直接 continue，既不进 rules 也不进 skipped，
      // 用户粘完以为全加进去了。
      dropped.push({ line: index + 1, text: line, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    rules.push({ from, to });
  }

  return { rules, skipped, dropped };
}

/** 两份配置是否等价（只比数据面关心的字段，忽略纯展示差异）。 */
export function settingsEqual(a: PurgeSettings, b: PurgeSettings): boolean {
  return JSON.stringify(sortSettings(a)) === JSON.stringify(sortSettings(b));
}

/** 稳定化：键排序后再序列化，避免键序不同被误判为「有差异」。 */
function sortSettings(value: PurgeSettings): unknown {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([k, v]) => [k, walk(v)]),
      );
    }
    return input;
  };
  return walk(value);
}

/** 未保存草稿的本地备份（防误刷新/误关页丢改动）。 */
export const DRAFT_BACKUP_KEY = 'aigx.purge.draftBackup';

/** 备份存活上限：超过一天基本是上次遗留，恢复它比丢掉更危险。 */
export const DRAFT_BACKUP_TTL_MS = 24 * 60 * 60 * 1000;

export interface DraftBackup {
  settings: PurgeSettings;
  savedAt: number;
}

/**
 * 读草稿备份。**过期/坏值一律当作没有**。
 *
 * 为什么需要它：破甲页的改动只存在内存里，点「保存」才落库——用户编辑十分钟、
 * 顺手刷新看统计，草稿全丢且没有任何提示。这类损失看不见（没有报错），最难
 * 事后追。
 */
export function readDraftBackup(
  get: (k: string) => string | null,
  now: number = Date.now(),
): DraftBackup | null {
  try {
    const raw = get(DRAFT_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftBackup>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.savedAt !== 'number' || !parsed.settings) return null;
    if (now - parsed.savedAt > DRAFT_BACKUP_TTL_MS) return null;
    return { settings: parsed.settings as PurgeSettings, savedAt: parsed.savedAt };
  } catch {
    return null;
  }
}

/** 写草稿备份；空草稿（没有实际改动）时移除键，不留无意义条目。 */
export function writeDraftBackup(
  settings: PurgeSettings | null,
  set: (k: string, v: string) => void,
  remove: (k: string) => void,
  now: number = Date.now(),
): void {
  try {
    if (!settings) {
      remove(DRAFT_BACKUP_KEY);
      return;
    }
    set(DRAFT_BACKUP_KEY, JSON.stringify({ settings, savedAt: now }));
  } catch {
    // localStorage 满/禁用：静默。备份是便利，不能反过来打断编辑
  }
}

/** 生效项摘要导出成纯文本（贴给同事/贴进工单时用，不带 UI 装饰）。
 *  **已被 `summaryTextWithOff` 取代**：后者除生效项外还带「配了但没启用」那段，
 *  而这份文本是给别人看的——只列生效项会让读的人以为「没列出来的都没配」。
 *  旧函数与它的两条测试一并删掉（留着会让「测试还在跑」掩盖「产品已不用」）。 */

/** 生效项摘要的一条：`key` 是 i18n 文案（含 `{{n}}` 等占位），`params` 是插值，
 *  `anchor` 是 `data-purge-fix` 锚点（点了滚到对应配置区）。 */
export interface ActiveItem {
  key: string;
  params?: Record<string, string | number>;
  /** 点了跳到哪：复用它旁边体检告警的锚点值 */
  anchor?: string;
}

/**
 * 「当前生效项」摘要（纯函数，便于单测）。
 *
 * 为什么需要：破甲有 8 个开关 + 两张词表 + 模板/预设/技能四块配置，配到
 * 十几项之后没人能一眼说出「现在到底哪些治理在生效」——只能逐个开关去数。
 * 这里按**数据面的真实语义**汇总（词表只算启用行、异源要看有没有模型），
 * 总开关关闭时明确说「全关」而不是列出零散项。
 */
export function buildActiveSummary(settings: PurgeSettings): ActiveItem[] {
  if (!settings.enabled) return [{ key: '总开关关闭：数据面不做任何治理' }];
  const items: ActiveItem[] = [];
  if (settings.system_normalize) items.push({ key: 'system 归一化', anchor: 'switches' });
  const deadZone = (settings.rewrite_rules ?? []).filter((rule) => rule.enabled !== false);
  if (settings.dead_zone_rewrite) {
    items.push(
      deadZone.length > 0
        ? { key: '死区词改写（{{n}} 条启用）', params: { n: deadZone.length }, anchor: 'dead-zone-table' }
        : { key: '死区词改写（开关开着但无启用行）', anchor: 'dead-zone-table' },
    );
  }
  const synonyms = (settings.synonym_pairs ?? []).filter((rule) => rule.enabled !== false);
  if (settings.synonym_enabled) {
    items.push(
      synonyms.length > 0
        ? { key: '同义词替换（{{n}} 条启用）', params: { n: synonyms.length }, anchor: 'synonym-table' }
        : { key: '同义词替换（开关开着但无启用行）', anchor: 'synonym-table' },
    );
  }
  if (settings.reduce_reasoning) {
    items.push({
      key: '降思考档位 → {{floor}}',
      params: { floor: settings.reasoning_floor || '—' },
      anchor: 'switches',
    });
  }
  if (settings.cross_source_fallback) {
    const models = settings.fallback_models ?? [];
    items.push(
      models.length > 0
        ? {
            key: '异源递进（{{n}} 个模型，第 {{attempt}} 轮起）',
            params: { n: models.length, attempt: settings.fallback_trigger_attempt },
            anchor: 'fallback-models',
          }
        : { key: '异源递进（开关开着但无候选模型）', anchor: 'fallback-models' },
    );
    if (settings.reasoning_stop !== false) {
      items.push({
        key: '思考链早停（reasoning 前 {{n}} 字符）',
        params: { n: settings.reasoning_prefix_chars ?? 900 },
        anchor: 'reasoning-prefix-chars',
      });
    }
  }
  if (settings.skill_inject) {
    items.push({
      key: '技能注入（上限 {{limit}} 字符）',
      params: { limit: settings.skill_inject_limit },
      anchor: 'skill-dir',
    });
  }
  if (settings.structured_prompt) {
    const template = settings.active_template?.trim();
    items.push(
      template
        ? { key: '结构化提示（模板「{{name}}」）', params: { name: template }, anchor: 'templates' }
        : { key: '结构化提示（默认后缀）', anchor: 'templates' },
    );
  }
  if (settings.auto_preset) {
    const pinned = settings.auto_preset_id?.trim();
    items.push(
      pinned
        ? { key: '按模型套预设（固定「{{id}}」）', params: { id: pinned }, anchor: 'auto-preset-id' }
        : { key: '按模型套预设（自动匹配）', anchor: 'auto-preset-id' },
    );
    const position = settings.auto_preset_position ?? 'head';
    if (position !== 'head') {
      items.push({
        key: '预设注入位置：{{pos}}',
        params: { pos: position },
        anchor: 'auto-preset-position',
      });
    }
  }
  return items;
}

/** 导入校验结论：`fatal` 非空 = 拒绝导入；`warnings` = 可导入但有风险。 */export interface ImportVerdict {
  fatal: string[];
  warnings: string[];
}

/** 必须是「数组，且每个元素都是对象」的字段（渲染期会 `.map` 或取属性）。 */
/** **元素是对象**的数组字段（词表两表 + 模板表）：非对象条目会让渲染报错。 */
const OBJECT_ARRAY_FIELDS = [
  'rewrite_rules',
  'synonym_pairs',
  'structured_templates',
] as const;

/**
 * **元素是字符串**的数组字段。
 *
 * 为什么要分开：这里原本和对象数组混在同一个 `ARRAY_FIELDS` 里，用「元素必须是
 * 对象」校验 —— 于是本页导出的配置（`fallback_models: ["glm-5"]`）**再导回来会被
 * 判「结构有问题」直接拒绝**，导出的文件自己导不进去。这是导出-导入闭环的自洽性
 * 问题，不是使用者的错。
 */
const STRING_ARRAY_FIELDS = [
  'fallback_models',
  'normalize_strip_prefixes',
  'refusal_patterns',
  'failure_filter_keywords',
  'failure_empty_keywords',
] as const;

/** 必须是「数组元素都带 string 型 from/to」的字段（词表两表）。 */
const RULE_TABLE_FIELDS = ['rewrite_rules', 'synonym_pairs'] as const;

/**
 * 导入配置的结构校验（纯函数，便于单测）。
 *
 * 两级判定是刻意的：
 * - **fatal**：结构坏了就渲染不出来（`synonym_pairs` 不是数组 → `.map` 抛错
 *   整页白屏；规则行 from 是数字 → React 渲染对象报错）。这类必须拒绝导入。
 * - **warnings**：能渲染但语义可疑（数字字段越界/是字符串 → 保存时被 clamp，
 *   用户看不到差异；模板缺名 → 无法被 `active_template` 选中）。提示但仍导入，
 *   因为「先看一眼再修」比「拒之门外」更符合导出-手改-再导入的工作流。
 *
 * 缺省字段一律不算问题：旧后端不返回 `structured_templates` 等，导出的旧文件
 * 本来就该能导回来。
 */
export function validateImportedSettings(raw: unknown): ImportVerdict {
  const fatal: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { fatal: ['配置根节点不是对象'], warnings };
  }
  const settings = raw as Record<string, unknown>;

  for (const field of OBJECT_ARRAY_FIELDS) {
    const value = settings[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      fatal.push(`${field} 不是数组`);
      continue;
    }
    if (value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
      fatal.push(`${field} 里存在非对象条目`);
    }
  }
  for (const field of STRING_ARRAY_FIELDS) {
    const value = settings[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      fatal.push(`${field} 不是数组`);
      continue;
    }
    // 非字符串条目**只警告**：渲染层会 `.join()`/`.map()`，不会白屏；
    // 判 fatal 会把「手改时写错一项」整份拒掉，与「先看一眼再修」的工作流冲突。
    if (value.some((item) => typeof item !== 'string')) {
      warnings.push(`${field} 里有非字符串条目（会在界面上显示为文本）`);
    }
  }
  for (const field of RULE_TABLE_FIELDS) {
    const value = settings[field];
    if (!Array.isArray(value)) continue;
    const bad = value.findIndex((rule) => {
      if (!rule || typeof rule !== 'object') return false; // 上一轮已按 fatal 处理
      const row = rule as Record<string, unknown>;
      return typeof row.from !== 'string' || typeof row.to !== 'string';
    });
    if (bad >= 0) fatal.push(`${field} 第 ${bad + 1} 条的原文/改写不是字符串`);
  }

  // 数字字段：越界或非数字都会被保存时静默 clamp，导入时就要说清楚
  for (const field of NUM_FIELDS) {
    const value = settings[field.key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      warnings.push(`${field.label} 不是有效数字，保存时会回落默认值`);
    } else if (value < field.min || value > field.max) {
      warnings.push(
        `${field.label} 为 ${value}，超出 ${field.min}–${field.max}，保存时会被夹到边界`,
      );
    }
  }

  // 枚举字段：非法值既不会被后端纠正（只兜空串），界面上又会变成「选不中任何一项」
  // 的下拉 —— 等于悄悄换了个档位，而用户以为自己导入的就是文件里写的那个。
  if (settings.reasoning_floor !== undefined) {
    const allowed = REASONING_FLOORS.map((item) => item.value);
    const value = settings.reasoning_floor;
    if (typeof value !== 'string' || !allowed.includes(value)) {
      warnings.push(
        `降档目标「${String(value)}」不是有效值（${allowed.join(' / ')}）：后端不清洗非空值，` +
          `保存后这个下拉会选不中任何一项`,
      );
    }
  }

  // 模板缺名：能渲染但选不中（active_template 按名匹配）
  if (Array.isArray(settings.structured_templates)) {
    const unnamed = settings.structured_templates.filter(
      (tpl) => !tpl || typeof tpl !== 'object' || typeof (tpl as { name?: unknown }).name !== 'string'
        || !(tpl as { name: string }).name.trim(),
    ).length;
    if (unnamed > 0) warnings.push(`${unnamed} 个结构化模板没有名称，无法被「当前启用模板」选中`);
  }

  // 启用的模板名悬空：后端会**静默回退**到 `structured_suffix`，用户以为在用自己的
  // 模板，实际走的是另一套文本。（体检里已有 `preset_missing` 管「固定预设 id 悬空」，
  // 这条是它的同族，之前漏了。）
  if (typeof settings.active_template === 'string' && settings.active_template.trim()) {
    const wanted = settings.active_template.trim();
    const names = Array.isArray(settings.structured_templates)
      ? settings.structured_templates
          .map((tpl) =>
            tpl && typeof tpl === 'object' ? String((tpl as { name?: unknown }).name ?? '') : '',
          )
          .filter(Boolean)
      : [];
    if (!names.includes(wanted)) {
      warnings.push(
        `「当前启用模板」指向「${wanted}」，但模板表里没有这个名字：后端会回退到固定后缀（structured_suffix）`,
      );
    }
  }

  // 布尔字段非布尔：会被当 falsy，开关静默关闭
  const boolKeys = [
    'enabled',
    'system_normalize',
    'dead_zone_rewrite',
    'synonym_enabled',
    'reduce_reasoning',
    'cross_source_fallback',
    'skill_inject',
    'structured_prompt',
    'auto_preset',
  ] as const;
  const badBool = boolKeys.filter(
    (key) => settings[key] !== undefined && typeof settings[key] !== 'boolean',
  );
  if (badBool.length > 0) {
    warnings.push(
      `这些开关不是布尔值，已按「明确表示真」的写法归一（true / 1 / "true" / "yes" / "on" 为开，其余为关）：` +
        badBool.join('、'),
    );
  }

  return { fatal, warnings };
}

export function splitList(value: string): string[] {  return value
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 换行分隔的词表（保留含逗号/空格的短语原文，拒绝话术词表用） */
export function splitLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 找出词表中重复的 key（大小写不敏感）。
 * 返回值是「重复的原文 → 出现下标列表」，首个出现项不算冲突目标，
 * 用于行内提示「该原文与第 N 行重复」。
 */
export function findDuplicates(items: string[]): Map<string, number[]> {
  const seen = new Map<string, number[]>();
  items.forEach((item, index) => {
    const key = item.trim().toLowerCase();
    if (!key) return;
    const list = seen.get(key);
    if (list) list.push(index);
    else seen.set(key, [index]);
  });
  // 只保留真正出现 ≥2 次的
  for (const [key, list] of seen) {
    if (list.length < 2) seen.delete(key);
  }
  return seen;
}

/** 降档目标候选（clamp_reasoning 只压 high/medium/xhigh/max 档） */
export const REASONING_FLOORS: Array<{ value: string; label: string }> = [
  { value: 'low', label: 'low（默认）' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'minimal', label: 'minimal' },
];

/** 后端 `normalize` 对两张词表的保留上限（超出静默截断，前端据此提前警示） */
export const RULE_TABLE_CAP = 200;
/** 后端 `normalize` 对异源模型列表的保留上限（同上） */
export const FALLBACK_MODELS_CAP = 16;
/** 后端 `normalize` 对若干字符串列表（剥离前缀/拒绝话术/失败关键词）的保留上限 */
export const LIST_CAP = 64;
/** 后端 `normalize` 对结构化模板的保留上限 */
export const TEMPLATES_CAP = 32;

/**
 * 关键词 → 预览样例。技能命中是**子串**匹配（`keyword_matches` 走
 * `contains`），所以样例只需把这个词原样包进一句自然语言里，既能验证
 * 「这个词命中」，也看得出注入块插在消息尾部的位置。
 */
export function skillKeywordSample(keyword: string): string {
  const trimmed = keyword.trim();
  return trimmed ? `请帮我处理一下 ${trimmed} 相关的问题` : '';
}

/**
 * 列表字段超限提示（`null` = 未超限）。
 *
 * 与后端 `normalize` 的 `take(N)` 一一对齐：超限部分保存时被丢弃，
 * 必须在输入框当场告知（静默截断是本模块反复踩的坑）。
 */
export function capError(
  items: readonly unknown[] | undefined,
  cap: number,
  label?: string,
): string | undefined {
  const n = items?.length ?? 0;
  if (n <= cap) return undefined;
  return label
    ? `${label}：已填 ${n} 项，上限 ${cap} 项，保存只保留前 ${cap} 项`
    : `已填 ${n} 项，上限 ${cap} 项：保存只保留前 ${cap} 项`;
}

/**
 * 配置体检告警 code → 修复入口锚点（`data-purge-fix` 属性值）。
 * 与后端 `config_warning_items` 的 code 注释保持同步。
 */
export const FIX_TARGETS: Record<string, string> = {
  fallback_empty: 'fallback-models',
  fallback_after_retry: 'fallback-attempts',
  fallback_duplicate: 'fallback-models',
  // 逐条审计（需要模型清单才判得出）：落点都是异源模型输入框/触发轮次——
  // 修法都在那一块（换模型 / 配价 / 开渠道），不必再分更多锚点。
  fallback_unpriced: 'fallback-models',
  fallback_same_vendor: 'fallback-models',
  fallback_no_channel: 'fallback-models',
  fallback_unknown: 'fallback-models',
  fallback_not_chat: 'fallback-models',
  fallback_disabled: 'fallback-models',
  skill_dir_empty: 'skill-dir',
  // 目录不存在/读不了：先去看目录配置（「新建技能」就在下面，会顺手建目录）
  skill_dir_missing: 'skill-dir',
  skill_dir_unreadable: 'skill-dir',
  // 缺 keywords / 正文超上限：落点是技能快照（那里列着每个技能的实际情况）
  skill_no_keywords: 'skill-snapshot',
  skill_body_over_limit: 'skill-snapshot',
  skill_keyword_short: 'skill-snapshot',
  chained_rewrite: 'dead-zone-table',
  dead_zone_all_disabled: 'dead-zone-table',
  synonym_all_disabled: 'synonym-table',
  structured_empty: 'templates',
  preset_missing: 'auto-preset-id',
};


/**
 * 预览输出 diff：行级 LCS 对齐 + 行内词级高亮（未变行原样）。
 *
 * 返回带标记的行序列，渲染层把 `-`/`+` 染红绿、`~` 拆前后缀染色。
 * 规模控制：行 DP O(行数²)，预览样例几十行内；行内词级对「成对出现的
 * 改写行」做词 LCS（词数几十内）。超过 400 行整段退化为：
 * 旧文本整红 + 新文本整绿（不追精确 diff，防卡顿）。
 */
export type PreviewDiffRow =
  | { kind: 'ctx'; text: string }
  | { kind: 'del'; text: string }
  | { kind: 'add'; text: string }
  | { kind: 'mod'; del: string; add: string };

/** 词级切分：CJK 单字成词 + 连续 ASCII 字母数字/符号段成词。 */
function splitTokens(line: string): string[] {
  const tokens: string[] = [];
  let buf = '';
  const isCjk = (ch: string): boolean => /[\u3000-\u9fff\uff00-\uffef]/.test(ch);
  for (const ch of line) {
    if (isCjk(ch)) {
      if (buf) { tokens.push(buf); buf = ''; }
      tokens.push(ch);
    } else if (/\s/.test(ch)) {
      if (buf) { tokens.push(buf); buf = ''; }
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/** 行级 LCS（O(n·m)，双序列回溯）。空串安全。 */
function lcsRows(a: string[], b: string[]): Array<{ take: 'a' | 'b' | 'both' }> {
  const n = a.length;
  const m = b.length;
  // DP 表压两行
  let prev = new Array<number>(m + 1).fill(0);
  let cur = new Array<number>(m + 1).fill(0);
  // 回溯需要的全表——行数小（≤400）可以接受 O(n·m) 数字矩阵
  const table: number[][] = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      cur[j] = a[i] === b[j] ? prev[j + 1] + 1 : Math.max(prev[j], cur[j + 1]);
    }
    table.unshift(cur.slice());
    const swap = prev; prev = cur; cur = swap;
  }
  // table[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const out: Array<{ take: 'a' | 'b' | 'both' }> = [];
  // 注意 table 存的行序：unshift 使 table[i] 对应 a 从 i 起
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ take: 'both' }); i += 1; j += 1; }
    else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) { out.push({ take: 'a' }); i += 1; }
    else { out.push({ take: 'b' }); j += 1; }
  }
  while (i < n) { out.push({ take: 'a' }); i += 1; }
  while (j < m) { out.push({ take: 'b' }); j += 1; }
  return out;
}

/** 主入口：old → new 的行级 diff；同位增删行折叠为 `mod`（行内词级染色由渲染层做）。 */
export function diffLines(oldText: string, newText: string): PreviewDiffRow[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  if (a.length * b.length > 400 * 400) {
    // 超大样例：整体红绿，不做精确 diff
    return [
      ...a.map((text): PreviewDiffRow => ({ kind: 'del', text })),
      ...b.map((text): PreviewDiffRow => ({ kind: 'add', text })),
    ];
  }
  const steps = lcsRows(a, b);
  const out: PreviewDiffRow[] = [];
  let ai = 0; let bi = 0;
  let pendingDel: string[] = [];
  let pendingAdd: string[] = [];
  const flush = (): void => {
    // 配对折叠：取 min(len) 对成 mod 行（渲染层做行内词级染色），余量整行 del/add
    const pairs = Math.min(pendingDel.length, pendingAdd.length);
    for (let k = 0; k < pairs; k += 1) {
      out.push({ kind: 'mod', del: pendingDel[k], add: pendingAdd[k] });
    }
    for (let k = pairs; k < pendingDel.length; k += 1) out.push({ kind: 'del', text: pendingDel[k] });
    for (let k = pairs; k < pendingAdd.length; k += 1) out.push({ kind: 'add', text: pendingAdd[k] });
    pendingDel = []; pendingAdd = [];
  };
  for (const step of steps) {
    if (step.take === 'both') { flush(); out.push({ kind: 'ctx', text: a[ai] }); ai += 1; bi += 1; }
    else if (step.take === 'a') { pendingDel.push(a[ai]); ai += 1; }
    else { pendingAdd.push(b[bi]); bi += 1; }
  }
  flush();
  return out;
}

/**
 * `mod` 行内部的词级 diff（渲染用）：返回 `{ keep1, del, keep2, add, keep3 }`
 * ——keep 部分原样渲染，del/add 染色。首尾公共前后缀先剥离；中段用
 * 贪心双指针求公共子序列做 keep2，其余归 del / add（词数几十内，足够快）。
 */
export function diffTokensInLine(
  oldLine: string,
  newLine: string,
): { keep1: string; del: string; keep2: string; add: string; keep3: string } {
  if (oldLine === newLine) return { keep1: oldLine, del: '', keep2: '', add: '', keep3: '' };
  const a = splitTokens(oldLine);
  const b = splitTokens(newLine);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let s = 0;
  while (
    s < a.length - p && s < b.length - p &&
    a[a.length - 1 - s] === b[b.length - 1 - s]
  ) s += 1;
  const keep1 = a.slice(0, p).join('');
  const keep3 = a.slice(a.length - s).join('');
  const midA = a.slice(p, a.length - s);
  const midB = b.slice(p, b.length - s);
  if (midA.length === 0 || midB.length === 0) {
    return { keep1, del: midA.join(''), keep2: '', add: midB.join(''), keep3 };
  }
  let del = '';
  let add = '';
  let keep2 = '';
  let i = 0; let j = 0;
  while (i < midA.length && j < midB.length) {
    if (midA[i] === midB[j]) { keep2 += midA[i]; i += 1; j += 1; }
    else if (midB.slice(j + 1).includes(midA[i])) { add += midB[j]; j += 1; }
    else { del += midA[i]; i += 1; }
  }
  while (i < midA.length) { del += midA[i]; i += 1; }
  while (j < midB.length) { add += midB[j]; j += 1; }
  return { keep1, del, keep2, add, keep3 };
}

/**
 * 预览输入解析：支持两种形态。
 *
 * 1. 裸文本（现状）：整段视作单条 user 消息。
 * 2. 角色前缀行：以 `system:` / `user:` / `assistant:`（大小写不限，冒号后
 *    至少一个空白）开头的行开启一条消息；后续无前缀行并入当前消息。
 *    粘贴整段对话即可进 dry-run——归一化作用于多条 system，死区词/同义词
 *    同时改 system+user（与线上链路口径一致）。
 *
 * 不含 `tool` 角色：改写链只处理 system/user，开放只会误导。
 */
export function parsePreviewMessages(
  text: string,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  let current: { role: 'system' | 'user' | 'assistant'; lines: string[] } | null = null;
  const ROLE_RE = /^(system|user|assistant):\s+(.*)$/i;
  const flush = (): void => {
    if (current) {
      // 尾部空行只可能是「结尾空白/残留 CR」——剔除；内容中间的空行保留。
      while (current.lines.length > 0 && current.lines[current.lines.length - 1].trim() === '') {
        current.lines.pop();
      }
      const content = current.lines.join('\n');
      if (content.trim() !== '') out.push({ role: current.role, content });
    }
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.match(ROLE_RE);
    if (m) {
      flush();
      current = {
        role: m[1].toLowerCase() as 'system' | 'user' | 'assistant',
        lines: [m[2]],
      };
    } else if (current) {
      current.lines.push(rawLine);
    } else {
      // 无前缀引导且尚未开消息：裸文本形态，整段累积为 user
      current = { role: 'user', lines: [rawLine] };
    }
  }
  flush();
  return out;
}

/** 预览模式：文本走 messages（旧路径），图片走单条 prompt（/v1/images/* 同一治理链）。 */
export type PurgePreviewMode = 'text' | 'image';

/** 预览请求体（buildPurgePreviewPayload 的返回；与 POST /api/purge/preview 的 body 同构） */
export interface PurgePreviewRequest {
  settings: PurgeSettings;
  messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  prompt?: string;
  model?: string;
  provider?: string;
}

/**
 * 构造改写预览的请求体（纯函数）。
 *
 * - 文本模式：与旧逻辑同一条 messages 路径（parsePreviewMessages 解析）；
 * - 图片模式：样例文本作为**单条** prompt 发送（不解析角色前缀），可选 provider；
 * - 输入为空（或文本解析不出任何消息）返回 null，由调用方提示「请输入预览样例」。
 */
export function buildPurgePreviewPayload(
  mode: PurgePreviewMode,
  input: string,
  settings: PurgeSettings,
  previewModel: string,
  previewProvider = '',
): PurgePreviewRequest | null {
  const model = previewModel.trim();
  if (mode === 'image') {
    if (input.trim() === '') return null;
    const provider = previewProvider.trim();
    return {
      settings,
      prompt: input,
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
    };
  }
  const parsed = parsePreviewMessages(input);
  if (parsed.length === 0) return null;
  return { settings, messages: parsed, ...(model ? { model } : {}) };
}

/** 预览结果格式化（与旧实现逐字一致）：单条取正文，多条逐条加 `[role]` 前缀。 */
export function formatPreviewMessages(
  msgs: Array<{ role: string; content: string | null }>,
): string {
  return msgs.length > 1
    ? msgs.map((m) => `[${m.role}]\n${m.content ?? ''}`).join('\n\n')
    : (msgs[0]?.content ?? '');
}

/** 「恢复简洁默认」只改草稿的补丁：关闭结构化提示、清空模板选择与后缀（保存后生效）。 */
export const SIMPLE_STRUCTURED_DEFAULTS: Partial<PurgeSettings> = {
  structured_prompt: false,
  active_template: '',
  structured_suffix: '',
};

/** 草稿里是否还有结构化相关内容可清（决定「恢复简洁默认」按钮是否可点）。 */
export function hasStructuredContent(settings: PurgeSettings): boolean {
  return Boolean(settings.structured_prompt)
    || (settings.active_template ?? '').trim() !== ''
    || (settings.structured_suffix ?? '').trim() !== '';
}

/**
 * 词表 CSV 解析（RFC 4180 最小实现：引号包裹/双引号转义/换行内嵌/CRLF/BOM）。
 *
 * 只接受两列；首行表头（`from,to` 或中文列名变体）可选；空行跳过；
 * 任何行不是两列或 `from` 为空 → 整单拒绝（`null`），不做半截导入。
 * 与 `lib/format.ts::toCsv` 对偶：本函数的输出可直接 `toCsv` 回写。
 */
export function parseRulesCsvDetailed(text: string):
  | { ok: true; rules: { from: string; to: string }[] }
  | { ok: false; line: number; reason: string } {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  const pushField = (): void => {
    row.push(field);
    field = '';
  };
  const pushRow = (): void => {
    pushField();
    rows.push(row);
    row = [];
  };
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) pushRow();
  // **保留原始行号**：整体拒绝是对的（不允许「导了一半」），但只报「格式不对」
  // 等于让用户自己在几十行里找错——诊断必须指出是第几行。
  const body = rows
    .map((cells, index) => ({ cells, line: index + 1 }))
    .filter((item) => item.cells.length > 0 && item.cells.some((cell) => cell.trim() !== ''));
  if (body.length === 0) return { ok: true, rules: [] };
  // 首行是表头（两列且都命中已知表头词）→ 丢弃。
  const HEAD_WORDS = new Set(['from', 'to', '原文', '改写为', '敏感词', '同义词']);
  const first = body[0].cells.map((cell) => cell.trim().toLowerCase());
  if (first.length === 2 && first.every((cell) => HEAD_WORDS.has(cell))) {
    body.shift();
  }
  const rules: { from: string; to: string }[] = [];
  for (const { cells, line } of body) {
    if (cells.length !== 2) {
      return { ok: false, line, reason: `第 ${line} 行不是两列（读到 ${cells.length} 列）` };
    }
    const from = cells[0].trim();
    const to = cells[1].trim();
    if (!from) return { ok: false, line, reason: `第 ${line} 行原文为空` };
    rules.push({ from, to });
  }
  return { ok: true, rules };
}

/** 兼容旧调用方：结构问题一律 `null`（具体哪一行用 `parseRulesCsvDetailed`）。 */
export function parseRulesCsv(text: string): { from: string; to: string }[] | null {
  const result = parseRulesCsvDetailed(text);
  return result.ok ? result.rules : null;
}

export function formatUptime(total: number, units: { sec: string; min: string; hour: string; day: string }): string {
  const seconds = Math.max(0, Math.floor(total));
  if (seconds < 60) return `${seconds} ${units.sec}`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} ${units.min}`;
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)} ${units.hour} ${Math.floor((seconds % 3600) / 60)} ${units.min}`;
  }
  return `${Math.floor(seconds / 86400)} ${units.day}`;
}

// ── 预览样例历史（localStorage，最近 8 条；微调词表时反复对照用）──────────

const PREVIEW_HISTORY_KEY = 'aigx.purge.previewHistory';
const PREVIEW_HISTORY_MAX = 8;
/** 单条上限：超出不入库（防整段协议粘贴把 localStorage 撑爆，5MB 限额） */
export const PREVIEW_HISTORY_ITEM_MAX = 4096;

/** 读历史：坏 JSON / 非字符串数组 → 空表。 */
export function readPreviewHistory(get: (k: string) => string | null): string[] {
  try {
    const raw = JSON.parse(get(PREVIEW_HISTORY_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === 'string').slice(0, PREVIEW_HISTORY_MAX);
  } catch {
    return [];
  }
}

/** 清空样例历史的确认文案（抽成纯函数便于单测；`null` = 无需确认） */
export function previewHistoryClearPrompt(
  count: number,
  tr: (key: string, params?: Record<string, string | number>) => string,
): string | null {
  if (count <= 0) return null;
  return tr('清空后这 {{n}} 条样例历史会从本地删除（不影响已保存的配置），且无法恢复。继续？', {
    n: count,
  });
}

/** 写历史：新样例去重置顶（去掉旧同值），截断到 8 条。 */
export function writePreviewHistory(
  items: string[],
  sample: string,
  set: (k: string, v: string) => void,
): string[] {
  const next = [
    sample,
    ...items.filter((x) => x !== sample),
  ].filter((x) => x.trim() !== '').slice(0, PREVIEW_HISTORY_MAX);
  try {
    set(PREVIEW_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // localStorage 满/禁用：静默，预览本体不受影响
  }
  return next;
}

/** 预设库筛选（搜索词 + 厂商）的持久化键。 */
const PRESET_FILTER_KEY = 'aigx.purge.presetFilter';
/** 搜索词上限：超出不入库（防超长串撑爆 localStorage） */
const PRESET_FILTER_Q_MAX = 200;

/** 预设库筛选条件（空串 = 不筛）。 */
export interface PresetFilter {
  q: string;
  vendor: string;
}

/**
 * 读回上次的预设库筛选。
 *
 * 为什么值得存：预设库有几十条，运维常按某厂商（或某个词）反复查；
 * 刷新一次就归零，等于每次都要重打一遍。坏 JSON / 类型不符 → 空筛选
 * （宁可从头筛，也不要拿脏值去请求后端）。
 */
export function readPresetFilter(get: (k: string) => string | null): PresetFilter {
  try {
    const raw = JSON.parse(get(PRESET_FILTER_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { q: '', vendor: '' };
    const record = raw as Record<string, unknown>;
    const q = typeof record.q === 'string' ? record.q.slice(0, PRESET_FILTER_Q_MAX) : '';
    const vendor = typeof record.vendor === 'string' ? record.vendor : '';
    return { q, vendor };
  } catch {
    return { q: '', vendor: '' };
  }
}

/** 写筛选：两项都空时移除键（不留 `{"q":"","vendor":""}` 垃圾）。 */
export function writePresetFilter(
  filter: PresetFilter,
  set: (k: string, v: string) => void,
  remove: (k: string) => void,
): void {
  try {
    if (!filter.q && !filter.vendor) remove(PRESET_FILTER_KEY);
    else
      set(
        PRESET_FILTER_KEY,
        JSON.stringify({ q: filter.q.slice(0, PRESET_FILTER_Q_MAX), vendor: filter.vendor }),
      );
  } catch {
    // localStorage 满/禁用：静默，筛选照常在本会话内工作
  }
}

/** localStorage 读写器：模块级常量（引用恒定，可安全进 useCallback 依赖）。 */
export const lsSetStable = (k: string, v: string): void => window.localStorage.setItem(k, v);
export const lsRemoveStable = (k: string): void => window.localStorage.removeItem(k);

/** sessionStorage 读写器（破甲 → AI 运维的一次性交接用；同上，引用恒定）。 */
const ssGetStable = (k: string): string | null => window.sessionStorage.getItem(k);
const ssSetStable = (k: string, v: string): void => window.sessionStorage.setItem(k, v);
const ssRemoveStable = (k: string): void => window.sessionStorage.removeItem(k);

/** `writePurgeAiHandoff` 的存储面（sessionStorage 薄壳；禁用时抛错由 store 自己吞）。 */
export const handoffStorage: PurgeAiStorage = {
  get: ssGetStable,
  set: ssSetStable,
  remove: ssRemoveStable,
};

/** 预览样例历史的导出/导入（团队共享同一批测试用例）。 */
export const PREVIEW_HISTORY_FILE_VERSION = 1;

/** 导出为 JSON 文本（带 version，便于以后兼容演进）。 */
export function exportPreviewHistory(items: string[]): string {
  return `${JSON.stringify({ version: PREVIEW_HISTORY_FILE_VERSION, samples: items }, null, 2)}\n`;
}

/**
 * 解析导入的样例历史文件。
 *
 * 接受三种形态：本页导出的 `{version, samples:[...]}`、裸数组、单个字符串。
 * 校验与写历史同一套口径（非空、单条 ≤4KB、去重保序、截断到 8 条）——
 * 导入路径如果比写入路径宽松，就会出现「导进来 20 条、刷新后只剩 8 条」的
 * 静默截断。无法解析返回 `null`（调用方区分「格式错」与「空文件」）。
 */
export function parsePreviewHistoryJson(text: string): string[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { samples?: unknown }).samples)
      ? (raw as { samples: unknown[] }).samples
      : typeof raw === 'string'
        ? [raw]
        : null;
  if (list === null) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > PREVIEW_HISTORY_ITEM_MAX) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(item);
    if (out.length >= PREVIEW_HISTORY_MAX) break;
  }
  return out;
}

/** 历史条目的展示摘要：首行截 46 字符（角色前缀形态保留前缀可读性）。 */
export function previewHistoryLabel(sample: string): string {
  const first = sample.split(/\r?\n/, 1)[0] ?? '';
  const prefix = /^(system|user|assistant):\s/i.test(first) ? '~ ' : '';
  const text = first.replace(/^(system|user|assistant):\s+/i, (m) => m);
  return prefix + (text.length > 46 ? `${text.slice(0, 46)}…` : text);
}

/** 历史写回（删除/清空共用）：`items` 为空时直接移除 key，不留空数组。 */
export function persistPreviewHistory(
  items: string[],
  set: (k: string, v: string) => void,
  remove: (k: string) => void,
): void {
  try {
    if (items.length === 0) remove(PREVIEW_HISTORY_KEY);
    else set(PREVIEW_HISTORY_KEY, JSON.stringify(items));
  } catch {
    // localStorage 满/禁用：静默，历史不进不删也不影响预览本体
  }
}

/**
 * 模板 JSON 导入解析：接受单对象 `{name, text}`、数组 `[{...}]` 或配置级
 * `{structured_templates: [...]}`（本页「导出配置」的产物反过来可导）。
 *
 * 校验：name/text 必须字符串；name 去空白后非空、≤64 字符；text ≤128KB；
 * name 相同（大小写不敏感）→后者跳过（同名 upsert 由调用方做 UI 提示）。
 * 返回 `{ templates, skipped }` 或错误串。
 */
export function parseTemplateJson(
  raw: string,
): { templates: Array<{ name: string; text: string }>; skipped: number } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { error: 'not-json' };
  }
  // 配置级形态取内嵌数组
  const holder = value as { structured_templates?: unknown };
  if (holder && typeof holder === 'object' && Array.isArray(holder.structured_templates)) {
    value = holder.structured_templates;
  }
  const list = Array.isArray(value) ? value : [value];
  const out: Array<{ name: string; text: string }> = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') { skipped += 1; continue; }
    const rec = item as { name?: unknown; text?: unknown };
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const text = typeof rec.text === 'string' ? rec.text : '';
    if (!name || name.length > 64 || text.length > 128 * 1024) { skipped += 1; continue; }
    const key = name.toLowerCase();
    if (seen.has(key)) { skipped += 1; continue; }
    seen.add(key);
    out.push({ name, text });
  }
  if (out.length === 0) return { error: 'no-valid' };
  return { templates: out, skipped };
}

/** 数字字段字符串镜像初值（从服务端配置派生） */
export function numRawOf(s: PurgeSettings): Record<NumKey, string> {
  return {
    skill_inject_limit: String(s.skill_inject_limit),
    fallback_trigger_attempt: String(s.fallback_trigger_attempt),
    retry_limit: String(s.retry_limit),
    reasoning_prefix_chars: String(s.reasoning_prefix_chars ?? 900),
  };
}

/**
 * 把配置里的数组字段兜成真数组。
 *
 * 为什么必须在**进入点**做（而不是渲染时逐处 `?.`）：
 * 词表/模板/异源模型在 JSX 里到处 `.map()`、`.length`、`.join()` —— 那些求值
 * 都发生在 `PurgeConsole` 自己的渲染作用域，**ErrorBoundary 接不住**（它只捕获
 * 子组件渲染时的异常）。进入点规范化一次，渲染层就永远拿到规范形状。
 */
export function normalizeSettingsArrays(settings: PurgeSettings): PurgeSettings {
  const arr = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  return {
    ...settings,
    // 旧后端不返回这两个字段：按默认值补齐，避免开关显示为关闭 / 数字变 NaN。
    reasoning_stop: settings.reasoning_stop !== false,
    reasoning_prefix_chars:
      typeof settings.reasoning_prefix_chars === 'number'
      && Number.isFinite(settings.reasoning_prefix_chars)
        ? settings.reasoning_prefix_chars
        : 900,
    auto_preset_position: ['head', 'tail', 'both'].includes(settings.auto_preset_position ?? '')
      ? (settings.auto_preset_position as string)
      : 'head',
    rewrite_rules: arr<PurgeRewriteRule>(settings.rewrite_rules),
    synonym_pairs: arr<PurgeRewriteRule>(settings.synonym_pairs),
    structured_templates: arr<PurgeTemplate>(settings.structured_templates),
    normalize_strip_prefixes: arr<string>(settings.normalize_strip_prefixes),
    fallback_models: arr<string>(settings.fallback_models),
  };
}

/** 按 NumKey 写回数字字段（显式分支，避免计算键的宽化类型） */
export function withNum(settings: PurgeSettings, key: NumKey, value: number): PurgeSettings {
  const next = { ...settings };
  if (key === 'skill_inject_limit') next.skill_inject_limit = value;
  else if (key === 'fallback_trigger_attempt') next.fallback_trigger_attempt = value;
  else if (key === 'retry_limit') next.retry_limit = value;
  else next.reasoning_prefix_chars = value;
  return next;
}

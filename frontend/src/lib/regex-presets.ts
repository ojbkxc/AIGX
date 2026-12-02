/**
 * 全局正则预设（纯前端）——作用于消息流三阶段的查找/替换引擎。
 *
 * 对齐 SillyTavern 的 `extension_settings.regex_presets` 的**语义**，但只做消息流
 * 改写，不做 prompt 注入位置（ST 的 markdownOnly / promptOnly / placement 一律不搬，
 * 见 IMPL-PLAN §8.2 不做清单）：
 *   - `send`    发送前改写用户输入（改的是真正发出去/落库的内容）；
 *   - `receive` 接收后改写模型回复（在流式结束时对完整累积串跑一次）；
 *   - `display` 展示前改写（只影响渲染，不改 state / 存储 / 复制内容）。
 *
 * 安全（防灾难性回溯，IMPL-PLAN §2.3 硬要求）：
 *   1. `find` 长度 > MAX_PATTERN_LEN(500) 拒绝编译，返回 error 'too-long'；
 *   2. `new RegExp` 全程 try/catch，坏正则**跳过该条**，不影响其它预设、绝不 throw；
 *   3. 绝不 eval / new Function，只用 RegExp 构造器；
 *   4. 单次输入 > MAX_INPUT_LEN(200_000) 时跳过 receive/display（流式大文本），
 *      只对 send 生效；另有 MAX_MS(50ms) 超时护栏——跨预设累计超时即中止后续预设
 *      并 warn（注意：单次 replace 内的灾难回溯无法在 JS 里中断，长度上限才是主防线）；
 *   5. flags 只接受 gimsuy 子集，并强制补 `g`（否则 replace 只替第一个）；
 *   6. 不持久化 compiled RegExp（不可序列化），每次按需编译。
 *
 * 存储走本机 localStorage（与 personas/dreamland 同风格），坏 JSON 一律兜底 `[]`，
 * 绝不 throw。本模块**零依赖**（不 import storage.ts / storage-keys.ts），将来要接
 * 服务端同步时用 `RegexPresetApiLike` 注入形状即可，不改本文件契约。
 */

/** 一条预设作用的消息流阶段。 */
export type RegexScope = 'send' | 'receive' | 'display';

/** 一条全局正则预设。`id` 用 crypto.randomUUID()（降级为随机串）。 */
export interface RegexPreset {
  id: string;
  name: string;
  /** 正则源（字符串，不是 RegExp 字面量）。 */
  find: string;
  /** 替换模板，支持 $1..$9 / $& 等原生 replace 语法。 */
  replace: string;
  /** 标志串，仅 gimsuy 子集；应用时强制补 g。 */
  flags: string;
  scope: RegexScope;
  enabled: boolean;
}

/**
 * 预留给将来服务端同步的注入形状（本期不实现，见 IMPL-PLAN §8.2）。
 * 结构上等价于本机存储的数组，保证 lib 未来可无缝换成远端读写。
 */
export type RegexPresetApiLike = RegexPreset[];

/** 本机存储键（登记在 lib/storage-keys.ts BIZ 下；此处直接写字面量以保持零依赖）。 */
export const REGEX_PRESETS_KEY = 'aigx_dreamland_regex_presets';

/** find 源串长度上限（字符）：超长拒绝编译。 */
export const MAX_PATTERN_LEN = 500;
/** 单次 applyPresets 输入长度上限（字符）：超长时 receive/display 直接跳过。 */
export const MAX_INPUT_LEN = 200_000;
/** 跨预设累计耗时护栏（毫秒）：超时中止后续预设。 */
export const MAX_MS = 50;

/** 允许的正则标志白名单。 */
const ALLOWED_FLAGS = new Set(['g', 'i', 'm', 's', 'u', 'y']);
const SCOPES = new Set<RegexScope>(['send', 'receive', 'display']);

/** 编译错误种类（UI 侧据此映射 i18n 文案，lib 不持有中文）。 */
export type CompileError = 'too-long' | 'invalid';

/** 编译结果：`re` 与 `error` 互斥（成功时 error=null，失败时 re=null）。 */
export interface CompiledPreset {
  re: RegExp | null;
  error: CompileError | null;
}

/** 把任意标志串收敛为白名单子集，并强制补 `g`（保留原有顺序，去重）。 */
export function normalizeFlags(flags: string): string {
  const seen = new Set<string>();
  for (const ch of flags) {
    if (ALLOWED_FLAGS.has(ch)) seen.add(ch);
  }
  seen.add('g');
  return [...seen].join('');
}

/** 编译单条预设。坏正则/超长不 throw，返回 error。 */
export function compilePreset(p: RegexPreset): CompiledPreset {
  if (p.find.length > MAX_PATTERN_LEN) return { re: null, error: 'too-long' };
  try {
    return { re: new RegExp(p.find, normalizeFlags(p.flags)), error: null };
  } catch {
    return { re: null, error: 'invalid' };
  }
}

/** 性能时钟（jsdom / node / 浏览器均有 performance）。 */
function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * 对一段文本应用某 scope 下所有**已启用**的预设（按列表顺序，逐条 replace）。
 *
 * - `presets` 省略时读本机缓存（`getRegexPresets()`）——供 Chat/AsstMessages 的一行
 *   调用点使用；测试传显式数组即纯函数。
 * - 空文本 / 无匹配预设 → 原样返回。
 * - `scope !== 'send'` 且输入 > MAX_INPUT_LEN → 原样返回（大文本护栏）。
 * - 坏正则 / 超长 / 空 find 的预设逐条跳过，不 throw。
 */
export function applyRegexPresets(
  text: string,
  scope: RegexScope,
  presets: readonly RegexPreset[] = getRegexPresets(),
): string {
  if (!text) return text;
  // 大文本护栏：流式累积串可能极长，receive/display 直接跳过（send 输入不会这么大）。
  if (scope !== 'send' && text.length > MAX_INPUT_LEN) return text;
  const active = presets.filter(
    (p) => p.enabled && p.scope === scope && p.find !== '',
  );
  if (active.length === 0) return text;

  let out = text;
  const start = now();
  for (const p of active) {
    const { re, error } = compilePreset(p);
    if (error || !re) continue;
    try {
      out = out.replace(re, p.replace);
    } catch {
      // replace 理论不抛；防御性跳过该条。
    }
    if (now() - start > MAX_MS) {
      // 跨预设累计超时：中止**后续**预设（当前这条已应用），避免拖死 UI 线程。
      console.warn(`[regex-presets] 应用超时（>${MAX_MS}ms），已跳过后续预设`);
      break;
    }
  }
  return out;
}

/** applyRegexPresets 的旧名别名（IMPL-PLAN §2.2 写作 applyPresets）。 */
export const applyPresets = applyRegexPresets;

// ── 存储 ──────────────────────────────────────────────────────────

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 逐条归一化：缺 id 的丢弃；scope 非法回落 'receive'；enabled 缺省 true。 */
function normalizePreset(raw: unknown): RegexPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  if (!id) return null;
  const scope = typeof o.scope === 'string' && SCOPES.has(o.scope as RegexScope)
    ? (o.scope as RegexScope)
    : 'receive';
  return {
    id,
    name: str(o.name),
    find: str(o.find),
    replace: str(o.replace),
    flags: str(o.flags),
    scope,
    enabled: o.enabled !== false,
  };
}

/**
 * 模块级缓存：Chat 每帧调用 applyRegexPresets 时避免反复 JSON.parse。
 * saveRegexPresets 写盘同时刷新缓存；invalidate 供外部（跨标签页 storage 事件）复位。
 */
let cache: RegexPreset[] | null = null;

/** 读全部预设。坏 JSON / 非数组 → []；坏记录逐条跳过。 */
export function loadRegexPresets(): RegexPreset[] {
  try {
    const raw = localStorage.getItem(REGEX_PRESETS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizePreset).filter((p): p is RegexPreset => p !== null);
  } catch {
    return [];
  }
}

/** 取缓存（未加载则读盘）。Chat / AsstMessages 的调用点用它，避免每帧解析。 */
export function getRegexPresets(): RegexPreset[] {
  if (cache === null) cache = loadRegexPresets();
  return cache;
}

/** 预设变更事件名：saveRegexPresets 同标签页广播，供 Chat 的 display 渲染刷新。 */
export const REGEX_PRESETS_CHANGED_EVENT = 'aigx-regex-presets-changed';

/** 写全部预设（隐私模式/配额满静默）；同时刷新缓存并广播变更事件。 */
export function saveRegexPresets(list: RegexPreset[]): void {
  cache = list;
  try {
    localStorage.setItem(REGEX_PRESETS_KEY, JSON.stringify(list));
  } catch {
    /* 配额满 / 隐私模式：静默 */
  }
  try {
    // 同标签页（设置页 → 聊天页）即时刷新；跨标签页由 storage 事件兜底。
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(REGEX_PRESETS_CHANGED_EVENT));
    }
  } catch {
    /* CustomEvent 不可用：忽略 */
  }
}

/** 复位缓存（下次 getRegexPresets 重新读盘）。 */
export function invalidateRegexPresetsCache(): void {
  cache = null;
}

// ── CRUD（纯函数，返回新数组，不改入参） ────────────────────────────

function makeId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* 老环境降级 */
  }
  return `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 构造一条新预设（缺省值：flags='g'、scope='receive'、enabled=true）。 */
export function createPreset(partial: Partial<RegexPreset> = {}): RegexPreset {
  return {
    id: partial.id ?? makeId(),
    name: partial.name ?? '',
    find: partial.find ?? '',
    replace: partial.replace ?? '',
    flags: partial.flags ?? 'g',
    scope: partial.scope ?? 'receive',
    enabled: partial.enabled ?? true,
  };
}

/** 按 id 新增或替换（存在则原位替换，保持列表顺序）。 */
export function upsertPreset(list: readonly RegexPreset[], preset: RegexPreset): RegexPreset[] {
  const i = list.findIndex((p) => p.id === preset.id);
  if (i < 0) return [...list, preset];
  const next = list.slice();
  next[i] = preset;
  return next;
}

/** 按 id 删除。 */
export function removePreset(list: readonly RegexPreset[], id: string): RegexPreset[] {
  return list.filter((p) => p.id !== id);
}

/** 按 id 设置启用状态。 */
export function setPresetEnabled(
  list: readonly RegexPreset[],
  id: string,
  enabled: boolean,
): RegexPreset[] {
  return list.map((p) => (p.id === id ? { ...p, enabled } : p));
}

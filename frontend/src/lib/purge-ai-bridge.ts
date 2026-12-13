/**
 * One-shot, same-tab handoff for explicitly previewed read-only diagnostics.
 * Use a new key so previously stored full configuration summaries are never
 * reintroduced into the Agent composer.
 */

/** sessionStorage 键（带版本号：结构变了下一次写入自然失效，不用写迁移）。 */
export const PURGE_AI_HANDOFF_KEY = 'aigx_read_only_diagnostic_handoff_v2';
const LEGACY_FULL_CONFIG_HANDOFF_KEY = 'aigx_purge_ai_handoff_v1';

/** 交接有效期：超过这个时长就不填（浏览器会话恢复会把旧值带回来）。 */
export const PURGE_AI_HANDOFF_TTL_MS = 30 * 60 * 1000;

/** 注入输入框的正文上限（字符）：再长就不是「一句话」了，用户还得自己删。 */
export const PURGE_AI_PROMPT_MAX_CHARS = 2400;

/** sessionStorage 的最小读写面（测试可注入，与 `PurgeConsole` 的 ls*Stable 同形态）。 */
export interface PurgeAiStorage {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
}

/** 交接内容（落盘形状即此，`v` 用于结构演进）。 */
export interface PurgeAiHandoff {
  v: 1;
  prompt: string;
  /** 写入时刻（unix ms）：TTL 判据 */
  at: number;
}

/**
 * 写交接（点「问 AI」时调用）。
 *
 * 存储不可用时返回 false，由确认框说明失败。不能静默改用剪贴板。
 */
export function writePurgeAiHandoff(
  prompt: string,
  storage: PurgeAiStorage,
  now: number = Date.now(),
): boolean {
  const text = prompt.trim();
  if (!text) return false;
  const payload: PurgeAiHandoff = {
    v: 1,
    prompt: text.slice(0, PURGE_AI_PROMPT_MAX_CHARS),
    at: now,
  };
  try {
    storage.set(PURGE_AI_HANDOFF_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * 读交接但**不删**（页面首帧判断「是不是从破甲页进来的」用）。
 *
 * 解析失败/结构不符/过期一律返回 `null`。过期项顺手删掉——留着只会在下一次
 * 判断里再被读一次，而它已经没有意义了。
 */
export function readPurgeAiHandoff(
  storage: PurgeAiStorage,
  now: number = Date.now(),
): PurgeAiHandoff | null {
  let raw: string | null = null;
  try {
    storage.remove(LEGACY_FULL_CONFIG_HANDOFF_KEY);
    raw = storage.get(PURGE_AI_HANDOFF_KEY);
  } catch {
    return null; // 禁用存储：当作没有交接
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    storage.remove(PURGE_AI_HANDOFF_KEY);
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    storage.remove(PURGE_AI_HANDOFF_KEY);
    return null;
  }
  const row = parsed as Record<string, unknown>;
  const prompt = typeof row.prompt === 'string' ? row.prompt : '';
  const at = typeof row.at === 'number' ? row.at : 0;
  if (row.v !== 1 || !prompt.trim()) {
    storage.remove(PURGE_AI_HANDOFF_KEY);
    return null;
  }
  if (!Number.isFinite(at) || now - at > PURGE_AI_HANDOFF_TTL_MS) {
    storage.remove(PURGE_AI_HANDOFF_KEY);
    return null;
  }
  return { v: 1, prompt, at };
}

/**
 * 取走交接正文并清掉键（`/agent` 挂载时调用）。
 *
 * **一次性的意义**：`/agent` 挂载在每次路由切换都会重新跑 effect，若不清键，
 * 用户离开再回来会被再填一次同一个摘要。
 */
export function consumePurgeAiHandoff(
  storage: PurgeAiStorage,
  now: number = Date.now(),
): string | null {
  const item = readPurgeAiHandoff(storage, now);
  if (!item) return null;
  storage.remove(PURGE_AI_HANDOFF_KEY);
  return item.prompt;
}

/** Agent 侧工具轨迹的最小形状（避免本文件依赖 `tool-steps.ts` 的类型）。 */
export interface PurgeToolTraceItem {
  name: string;
  args?: string;
}

/** 破甲相关的工具名（`aigx_config_set` 另按参数里的 `"purge"` 判）。 */
const PURGE_TOOL_NAMES = new Set([
  'aigx_purge_check',
  'aigx_purge_preset_probe',
]);

/**
 * 这一轮对话有没有碰过破甲 —— 决定 `/agent` 里要不要显示「去破甲控制台看结果」。
 *
 * 为什么按轨迹判而不是按「AI 说了什么」：模型复述自己不准确（它可能说「已调整
 * 破甲」而其实只读了一次）。轨迹里的工具名与参数是**实际发生过**的那一半。
 *
 * `aigx_config_set` 的参数是 JSON 文本，里面 `"key":"purge"` 才算——把 `key`
 * 取出再比，避免 `purge` 出现在别的字段值里（比如某个模板正文提到这个词）造成误判。
 */
export function touchedPurge(items: readonly PurgeToolTraceItem[]): boolean {
  for (const item of items) {
    if (PURGE_TOOL_NAMES.has(item.name)) return true;
    if (item.name !== 'aigx_config_set' || !item.args) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.args);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const key = (parsed as Record<string, unknown>).key;
    if (typeof key === 'string' && key === 'purge') return true;
  }
  return false;
}
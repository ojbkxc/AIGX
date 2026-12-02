/**
 * 心动梦境 · 用户人设（Persona）——最小档。
 *
 * 对齐 SillyTavern 的 persona 概念，但只做本轮需要的核心：**name + description**。
 * 用户侧身份在提示词里由 `{{user}}` 表达；有当前人设时用其名替换，并在 system prompt
 * 里追加一段【用户人设】（description 非空才注入）。position/depth/role/connections
 * 等高级档留远期（见 PARITY-PLAN §7 不做清单）。
 *
 * 存储走本机 localStorage，坏 JSON 一律兜底为空，绝不 throw。
 */

/** 一个人设：名字 + 描述（描述为空时只参与 {{user}} 替换，不注入 prompt 段）。 */
export interface Persona {
  id: string;
  name: string;
  description: string;
}

/** 人设列表存储键（本机）。 */
export const PERSONAS_KEY = 'aigx_dreamland_personas';
/** 当前选中人设 id 的存储键。 */
export const ACTIVE_PERSONA_KEY = 'aigx_dreamland_active_persona';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function normalizePersona(raw: unknown): Persona | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = str(obj.id);
  if (!id) return null;
  return { id, name: str(obj.name), description: str(obj.description) };
}

/** 读全部人设。坏 JSON/非数组 → []；坏记录逐条跳过。 */
export function loadPersonas(): Persona[] {
  try {
    const raw = localStorage.getItem(PERSONAS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizePersona).filter((p): p is Persona => p !== null);
  } catch {
    return [];
  }
}

/** 写全部人设（隐私模式写不进时静默）。 */
export function savePersonas(list: Persona[]): void {
  try {
    localStorage.setItem(PERSONAS_KEY, JSON.stringify(list));
  } catch {
    /* 配额满/隐私模式：静默 */
  }
}

/** 当前选中人设；未选/坏数据/不存在 → null。 */
export function getActivePersona(): Persona | null {
  try {
    const id = localStorage.getItem(ACTIVE_PERSONA_KEY);
    if (!id) return null;
    return loadPersonas().find((p) => p.id === id) ?? null;
  } catch {
    return null;
  }
}

/** 选中某个人设为当前（空 id = 清除）。 */
export function setActivePersona(id: string): void {
  try {
    if (id) localStorage.setItem(ACTIVE_PERSONA_KEY, id);
    else localStorage.removeItem(ACTIVE_PERSONA_KEY);
  } catch {
    /* 静默 */
  }
}

/** 人设 → prompt 段正文（description 非空才返回，空串表示不注入）。 */
export function composePersonaBlock(p: Persona): string {
  return p.description.trim();
}

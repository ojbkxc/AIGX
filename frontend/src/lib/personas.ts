import { dreamlandOwnerKey } from './storage-keys';
/**
 * 心动梦境 · 用户人设（Persona）——增强档（四段）。
 *
 * 对齐 SillyTavern 的 persona 概念，但不做 position/depth/role/connections 等
 * 注入旋钮（见 IMPL-PLAN §8.2 不做清单）——面向女性客户，人设要的是
 * 「我是谁、我长什么样、我们是什么关系」，所以扩为四段正文：
 *
 *   identity      身份/背景（你是谁）
 *   personality   性格/说话方式
 *   appearance    外貌/形象（可选）
 *   relationship  与角色的关系
 *
 * 用户侧身份在提示词里由 `{{user}}` 表达；有当前人设时用其名替换，并由
 * `composePersonaBlock` 拼成【用户人设】段注入 system prompt。
 *
 * 向后兼容：旧数据只有 `name + description`。`description` 字段**保留**（避免
 * 别处引用断链），归一化时若 `identity` 为空则取旧 `description`，做到无损迁移。
 *
 * 存储走本机 localStorage，坏 JSON 一律兜底为空，绝不 throw。
 */

/** 一个人设：名字 + 四段正文（+ 兼容保留的旧 description）。 */
export interface Persona {
  id: string;
  name: string;
  /** 身份/背景（你是谁） */
  identity: string;
  /** 性格/说话方式 */
  personality: string;
  /** 外貌/形象（可选） */
  appearance: string;
  /** 与角色的关系 */
  relationship: string;
  /** 【兼容保留】旧字段：迁移时合并进 identity，新写入时同步镜像，避免旧引用断链。 */
  description: string;
}

/** 人设列表存储键（本机）。 */
export const PERSONAS_KEY = 'aigx_dreamland_personas';
/** 当前选中人设 id 的存储键。 */
export const ACTIVE_PERSONA_KEY = 'aigx_dreamland_active_persona';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * 归一化单条人设记录（含旧数据迁移）。
 *
 * - 新字段缺省 `''`；
 * - `identity` 为空且存在旧 `description` → 迁移到 `identity`（无损）；
 * - `description` 始终保留：优先用原值，否则镜像 `identity`（新数据两者一致）。
 */
export function normalizePersona(raw: unknown): Persona | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = str(obj.id);
  if (!id) return null;
  const legacyDescription = str(obj.description);
  const identity = str(obj.identity) || legacyDescription;
  return {
    id,
    name: str(obj.name),
    identity,
    personality: str(obj.personality),
    appearance: str(obj.appearance),
    relationship: str(obj.relationship),
    // 旧记录有 description 就保留原值；新记录（无 description）镜像 identity。
    description: legacyDescription || identity,
  };
}

/** 读全部人设。坏 JSON/非数组 → []；坏记录逐条跳过。 */
export function loadPersonas(owner?: string): Persona[] {
  try {
    const raw = localStorage.getItem(owner ? dreamlandOwnerKey(PERSONAS_KEY, owner) : PERSONAS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizePersona).filter((p): p is Persona => p !== null);
  } catch {
    return [];
  }
}

/** 写全部人设（隐私模式写不进时静默）。 */
export function savePersonas(list: Persona[], owner?: string): void {
  try {
    localStorage.setItem(owner ? dreamlandOwnerKey(PERSONAS_KEY, owner) : PERSONAS_KEY, JSON.stringify(list));
  } catch {
    /* 配额满/隐私模式：静默 */
  }
}

/** 当前选中人设；未选/坏数据/不存在 → null。 */
export function getActivePersona(owner?: string): Persona | null {
  try {
    const id = localStorage.getItem(owner ? dreamlandOwnerKey(ACTIVE_PERSONA_KEY, owner) : ACTIVE_PERSONA_KEY);
    if (!id) return null;
    return loadPersonas(owner).find((p) => p.id === id) ?? null;
  } catch {
    return null;
  }
}

/** 选中某个人设为当前（空 id = 清除）。 */
export function setActivePersona(id: string, owner?: string): void {
  try {
    if (id) localStorage.setItem(owner ? dreamlandOwnerKey(ACTIVE_PERSONA_KEY, owner) : ACTIVE_PERSONA_KEY, id);
    else localStorage.removeItem(owner ? dreamlandOwnerKey(ACTIVE_PERSONA_KEY, owner) : ACTIVE_PERSONA_KEY);
  } catch {
    /* 静默 */
  }
}

/** 四段的展示顺序与标题（身份 → 性格 → 外貌 → 关系，提升模型遵循度）。 */
const PERSONA_SEGMENTS: Array<{ key: keyof Pick<Persona, 'identity' | 'personality' | 'appearance' | 'relationship'>; title: string }> = [
  { key: 'identity', title: '身份' },
  { key: 'personality', title: '性格' },
  { key: 'appearance', title: '外貌' },
  { key: 'relationship', title: '与角色的关系' },
];

/**
 * 人设 → prompt 段正文。
 *
 * 按「身份 / 性格 / 外貌 / 与角色的关系」拼多行短标题（空段跳过）；
 * 四段全空时返回空串（表示不注入）。兼容：旧数据只填了 description 时，
 * 归一化已把内容迁到 identity，因此会输出 `身份：…`。
 */
export function composePersonaBlock(p: Persona): string {
  const lines: string[] = [];
  for (const { key, title } of PERSONA_SEGMENTS) {
    const text = p[key].trim();
    if (text) lines.push(`${title}：${text}`);
  }
  return lines.join('\n');
}

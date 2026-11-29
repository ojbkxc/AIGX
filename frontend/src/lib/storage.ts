/**
 * AIGX · 类型安全的 localStorage / sessionStorage 读写助手（Phase 1 建库，不迁调用方）。
 *
 * 纪律：
 * - 键一律取自 ./storage-keys 的 STORAGE_KEYS（或通配 builder tableColcfgKey /
 *   tablePageSizeKey），本模块与调用方都不写键名字面量，编译期强制入册；
 * - 存储不可用（隐私模式 / 禁用 / 配额满）一律静默：读回 null、写丢弃——
 *   持久化是便利，不能反过来打断功能（与既有 filterMemory / tableColumns 口径一致）；
 * - JSON 读：缺失或存坏（解析失败）回落传入的 fallback，绝不抛；
 * - 兼容旧键：readWithLegacy 读时优先新、回落旧；migrateLegacyKey 一次性搬迁。
 *
 * sessionStorage 同款：每个函数带 area 参数（'local' 默认 / 'session'）。
 */
import { type StorageKey } from './storage-keys';

/** 键类型从本模块转出：调用方读/写键与传键类型常同处一处，省一次 import */
export type { StorageKey } from './storage-keys';

/** 存储面：local = 跨会话持久；session = 同标签页生命周期 */
export type StorageArea = 'local' | 'session';

function areaStorage(area: StorageArea): Storage {
  return area === 'session' ? window.sessionStorage : window.localStorage;
}

/** 读：存储不可用视同缺失 */
function safeGet(storage: Storage, key: StorageKey): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

/** 写：存储不可用静默丢弃 */
function safeSet(storage: Storage, key: StorageKey, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // 配额满 / 禁用：静默
  }
}

/** 删：存储不可用静默 */
function safeRemove(storage: Storage, key: StorageKey): void {
  try {
    storage.removeItem(key);
  } catch {
    // 静默
  }
}

/** 读字符串；不存在或存储不可用返回 null */
export function getString(key: StorageKey, area: StorageArea = 'local'): string | null {
  return safeGet(areaStorage(area), key);
}

/** 写字符串；存储不可用静默丢弃 */
export function setString(key: StorageKey, value: string, area: StorageArea = 'local'): void {
  safeSet(areaStorage(area), key, value);
}

/** 删键；存储不可用静默 */
export function remove(key: StorageKey, area: StorageArea = 'local'): void {
  safeRemove(areaStorage(area), key);
}

/**
 * 读 JSON；缺失或存坏（解析失败）回落 fallback。
 * 不做形态校验——调用方对 fallback 与返回值的契约负责（tableColumns 的逐字段
 * 校验是调用方职责，本层只管存取）。
 */
export function getJSON<T>(key: StorageKey, fallback: T, area: StorageArea = 'local'): T {
  const raw = safeGet(areaStorage(area), key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // 存坏：按缺失处理
    return fallback;
  }
}

/** 写 JSON（序列化失败 / 存储不可用均静默） */
export function setJSON<T>(key: StorageKey, value: T, area: StorageArea = 'local'): void {
  try {
    safeSet(areaStorage(area), key, JSON.stringify(value));
  } catch {
    // 循环引用等理论不可达：静默
  }
}

/**
 * 读时兼容旧键：优先读新键，新键缺失回落旧键（只读不写不删）。
 * Phase 2 迁移过渡期用：新键尚未写入前，老用户仍能从旧键读到值。
 */
export function readWithLegacy(
  key: StorageKey,
  legacyKey: StorageKey,
  area: StorageArea = 'local',
): string | null {
  const current = safeGet(areaStorage(area), key);
  if (current !== null) return current;
  return safeGet(areaStorage(area), legacyKey);
}

/**
 * 一次性把旧键的值搬到新键：
 * - 旧键无值 → 返回 false，什么都不动；
 * - 新键已有值 → 不覆盖（用户当前设置优先），只删旧键，返回 true（迁移完成）；
 * - 旧键有值、新键空 → 写新键、删旧键，返回 true。
 */
export function migrateLegacyKey(
  legacyKey: StorageKey,
  currentKey: StorageKey,
  area: StorageArea = 'local',
): boolean {
  const storage = areaStorage(area);
  const raw = safeGet(storage, legacyKey);
  if (raw === null) return false;
  if (safeGet(storage, currentKey) !== null) {
    safeRemove(storage, legacyKey);
    return true;
  }
  safeSet(storage, currentKey, raw);
  safeRemove(storage, legacyKey);
  return true;
}

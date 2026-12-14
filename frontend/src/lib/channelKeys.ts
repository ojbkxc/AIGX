export interface ChannelKeySnapshot {
  api_key?: string;
  /** 多 API Key（脱敏形态：id + key_hint + status + 冷却/最近失败；不含明文） */
  api_keys?: Array<{
    id: string;
    key_hint: string;
    status?: string;
    cooldown_until?: number | null;
    last_error?: string | null;
    /** 用户备注（可选） */
    note?: string;
  }>;
}

/**
 * 多 API Key 编辑行（表单形态）。
 *
 * - `id` 有值 = 已存在的 Key（回填 hint/status/冷却）；留空 `key` = 保持原密钥。
 * - `id` 缺省 = 新增行；只有 `key` 非空才会提交。
 * - `deleted` 仅对已存在行有意义：标记删除（可撤销），提交 `{id, delete:true}`。
 * - `legacy` = 旧版单 Key 的合成行（id 固定 `__legacy__`，hint 为后端掩码串）；
 *   存在即提交以让后端纳入多 Key，删除该行 = 显式清掉旧 Key。
 * - `note` = 用户备注（可选，≤100 字，空串 = 清除）。
 * - `origEnabled` / `origNote` 记录回填值，用于判断用户是否真的改过（未改不提交）。
 */
export interface ChannelKeyForm {
  id?: string;
  key: string;
  enabled: boolean;
  deleted: boolean;
  legacy?: boolean;
  note: string;
  origEnabled?: boolean;
  origNote?: string;
  hint?: string;
  status?: string;
  cooldown_until?: number | null;
  last_error?: string | null;
}

/** 旧版单 Key 合成行的 sentinel id（后端契约） */
export const LEGACY_KEY_ID = '__legacy__';

/** 新建一个空的多 Key 行 */
export function emptyKeyRow(): ChannelKeyForm {
  return { key: '', enabled: true, deleted: false, note: '' };
}

/** 由后端回显的掩码 `api_key` 生成「旧版单 Key」合成行（编辑旧渠道时用） */
export function legacyKeyRow(maskedApiKey: string): ChannelKeyForm {
  return {
    id: LEGACY_KEY_ID,
    key: '',
    enabled: true,
    deleted: false,
    legacy: true,
    note: '',
    hint: maskedApiKey,
  };
}

/**
 * 渠道列表项 → 多 Key 编辑行快照（编辑弹窗与 Key 池 Drawer 共用）。
 *
 * 只回脱敏 hint + 状态 + 冷却 + 备注；明文永远留空（留空 = 保持原密钥）。
 * 旧版单 Key 渠道（api_keys 为空但 legacy api_key 非空）合成一行 sentinel 行，
 * 提交时让后端把它纳入多 Key；删除该行 = 显式清掉旧 Key。
 */
export function channelKeyRows(ch: ChannelKeySnapshot): ChannelKeyForm[] {
  const rows: ChannelKeyForm[] = (ch.api_keys || []).map((k) => ({
    id: k.id,
    key: '',
    enabled: k.status !== 'disabled',
    origEnabled: k.status !== 'disabled',
    deleted: false,
    note: k.note || '',
    origNote: k.note || '',
    hint: k.key_hint,
    status: k.status,
    cooldown_until: k.cooldown_until ?? null,
    last_error: k.last_error ?? null,
  }));
  if (rows.length === 0 && ch.api_key) {
    rows.push(legacyKeyRow(ch.api_key));
  }
  return rows;
}

/**
 * 构造请求体 `api_keys`（三态，与后端 `ChannelRequest.api_keys` 对齐）：
 * - `undefined` = 不提交（新增无 Key / 编辑未改动 = 保持原值）
 * - `[]` = 显式清空（勾选「无密钥」时清掉全部多 Key；或仅删除了旧版单 Key）
 * - 有值 = 按列表应用：已有行有 id 无 key=保持、有 id 有 key=替换、无 id 有 key=新增、
 *   `delete:true` = 删除、`id:'__legacy__'` = 把旧版单 Key 纳入多 Key。
 *
 * 关键点（与后端 `apply_api_keys` 的一致性）：提交列表会**整体替换** api_keys，
 * 所以未删除的已有行必须全部带上（否则会被当成删除）；只有完全没改动时才省略字段。
 * 旧版单 Key 行只要存在（未删除）就提交——让后端把它纳入多 Key；删除该行则跳过，
 * 配合非空列表/空列表语义清掉旧 Key。
 */
export function buildApiKeysPayload(
  rows: ChannelKeyForm[],
  opts: { multiKey: boolean; noKey: boolean },
): Array<Record<string, unknown>> | undefined {
  if (!opts.multiKey) return undefined;
  if (opts.noKey) return [];
  const changed = rows.some((r) => {
    if (r.legacy) return true; // 旧版单 Key 行存在即提交（迁移或删除清空）
    if (!r.id) return r.key.trim() !== '';
    return (
      r.deleted ||
      r.key.trim() !== '' ||
      r.enabled !== r.origEnabled ||
      r.note !== (r.origNote ?? '')
    );
  });
  if (!changed) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const note = r.note.trim();
    if (r.legacy) {
      if (r.deleted) continue; // 不提交 = 显式清掉旧 Key
      const key = r.key.trim();
      out.push({ id: r.id, enabled: r.enabled, note, ...(key ? { key } : {}) });
      continue;
    }
    if (!r.id) {
      const key = r.key.trim();
      if (key) out.push({ key, enabled: r.enabled, note });
      continue;
    }
    if (r.deleted) {
      out.push({ id: r.id, delete: true });
      continue;
    }
    const key = r.key.trim();
    out.push({ id: r.id, enabled: r.enabled, note, ...(key ? { key } : {}) });
  }
  return out;
}

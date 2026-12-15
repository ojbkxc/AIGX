// 心动梦境角色卡服务端契约（对照 src/dreamland/mod.rs）。
//
// 卡片字段是 camelCase（后端 `#[serde(rename_all="camelCase")]`），与前端
// `DreamCharacter` 直接对齐——收发零映射。端点按用户隔离（后端 verify_user），
// 未就绪（404 / 测试替身缺方法）时调用方降级 localStorage。
//
// 契约总览：
//   GET    /api/dreamland/characters            → { success, data: DreamCharacter[], default_id }
//   POST   /api/dreamland/characters            body=DreamCharacter（id 可缺省）→ { success, data }
//   DELETE /api/dreamland/characters/{id}       → { success, data: null }
//   PUT    /api/dreamland/characters/{id}/default → { success, data: { default_id } }
import { API_BASE, request } from '../client';

/** 服务端返回的卡片形状（= 前端 DreamCharacter，含 user_id 但前端不用）。 */
export interface DreamlandCardWire {
  id: string;
  userId?: string;
  name: string;
  avatar: string;
  tagline: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  exampleDialogue: string;
  systemPrompt: string;
  tags: string[];
  alternateGreetings: string[];
  characterBook?: unknown;
  /* ── 字段保真（A1）：与后端 camelCase 零映射 ── */
  postHistoryInstructions?: string;
  creatorNotes?: string;
  creator?: string;
  characterVersion?: string;
  groupOnlyGreetings?: string[];
  nickname?: string;
  depthPrompt?: { prompt: string; depth: number; role: 'system' | 'user' | 'assistant' };
  talkativeness?: number;
  favorite?: boolean;
  extensions?: Record<string, unknown>;
  cardExtras?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** 列表响应：data 是卡片数组，default_id 是默认角色 id（可能为 null）。 */
export interface DreamlandListEnvelope {
  success?: boolean;
  data?: DreamlandCardWire[];
  default_id?: string | null;
}

export interface DreamlandCardEnvelope {
  success?: boolean;
  data?: DreamlandCardWire;
}

export const endpoints = {
  listDreamlandCharacters: (signal?: AbortSignal): Promise<DreamlandListEnvelope> =>
    request<DreamlandListEnvelope>('GET', `${API_BASE}/dreamland/characters`, null, { signal }),

  upsertDreamlandCharacter: (card: DreamlandCardWire): Promise<DreamlandCardEnvelope> =>
    request<DreamlandCardEnvelope>('POST', `${API_BASE}/dreamland/characters`, card),

  deleteDreamlandCharacter: (id: string): Promise<{ success?: boolean }> =>
    request<{ success?: boolean }>('DELETE', `${API_BASE}/dreamland/characters/${encodeURIComponent(id)}`),

  setDefaultDreamlandCharacter: (id: string): Promise<{ success?: boolean; data?: { default_id?: string } }> =>
    request<{ success?: boolean; data?: { default_id?: string } }>(
      'PUT',
      `${API_BASE}/dreamland/characters/${encodeURIComponent(id)}/default`,
    ),
};

import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { DebugMessage } from '../components/chat/types';
import {
  loadCharactersFromServer,
  loadSessionBinding,
  matchSpeakingCharacter,
  type DreamCharacter,
  type SessionCharacterBinding,
} from '../lib/dreamland';
import { fromPersistedMessage, isDebugMessage } from './chat-session';

/**
 * 拉取会话详情（P0-1）。
 *
 * **读取失败 ≠ 空会话**：失败必须走 `ok:false` 分支，绝不能返回空消息表让调用方
 * 当作正常数据 `setMessages([])` —— 那样 debounce / saveActiveNow 会把
 * `PUT {"messages":[]}` 写回服务端，一次瞬时 5xx 就永久清空该会话历史
 * （见 docs/ui/UI-AUDIT-2.md P0-1 的运行时实证）。
 */
export type ActiveCast = {
  ownerId?: string;
  ownerToken?: string | null;
  sessionId: string;
  required: boolean;
  binding: SessionCharacterBinding | null;
  /** Account-scoped server cards stay in memory; never copied to a global cache here. */
  cards: DreamCharacter[];
};

type SessionDetail = {
  ok: boolean;
  msgs: DebugMessage[];
  model: string;
  title: string;
  cast: ActiveCast;
};

export async function fetchSessionDetail(id: string, dreamlandRoute = false, signal?: AbortSignal): Promise<SessionDetail> {
  const ownerToken = getToken();
  const empty: ActiveCast = { sessionId: id, required: dreamlandRoute, binding: null, cards: [] };
  try {
    const detail = await api.getChatSession(id, signal);
    const session = detail.data?.session;
    if (detail.success === false || (session?.id && session.id !== id)) throw new Error('Session not available');
    if (signal?.aborted || getToken() !== ownerToken) throw new Error('Session changed');
    const ownerId = ownerToken && typeof session?.user_id === 'string' && session.user_id.trim()
      ? session.user_id : undefined;
    const serverIds = session?.dreamland_character_ids ?? [];
    const local = ownerId ? loadSessionBinding(id, ownerId) : null;
    const sameCast = !serverIds.length || (local?.characterIds.length === serverIds.length &&
      serverIds.every((characterId, i) => local.characterIds[i] === characterId));
    let binding = sameCast && local?.systemPrompt.trim() ? local : null;
    let cards: DreamCharacter[] = [];
    if (serverIds.length) {
      const server = await loadCharactersFromServer(api, { cache: false, signal });
      if (signal?.aborted || getToken() !== ownerToken) throw new Error('Session changed');
      const matched = serverIds.map((characterId) => server.items.find((item) => item.id === characterId))
        .filter((item): item is DreamCharacter => Boolean(item));
      // A successful authoritative read with a missing role invalidates even a
      // previously saved snapshot. An unavailable read may use only this account's snapshot.
      if (server.available && matched.length === serverIds.length) cards = matched;
      else if (server.available || !binding?.ownerId) binding = null;
      if (cards.length) {
        binding = {
          sessionId: id, ownerId: session?.user_id, characterIds: serverIds,
          characters: cards.map(({ id: characterId, name, avatar }) => ({ id: characterId, name, avatar })),
          systemPrompt: binding?.systemPrompt ?? '', updatedAt: binding?.updatedAt ?? 0,
        };
      }
    }
    return {
      ok: true,
      msgs: tagCharacterOnLoad(
        (detail.data?.messages ?? []).filter(isDebugMessage).map(fromPersistedMessage),
        binding?.characters ?? [],
      ),
      cast: { sessionId: id, ownerId, ownerToken, required: dreamlandRoute || serverIds.length > 0 || Boolean(local), binding, cards },
      model: session?.model ?? '',
      title: session?.title ?? '',
    };
  } catch {
    return { ok: false, msgs: [], model: '', title: '', cast: empty };
  }
}

/** 会话消息载入后的归属补标（批 4）：群聊开场白等以【角色名】开头的消息
 *  在落库时还没打 character，读回时按 roster 补上；未命中不动，不猜测。 */
function tagCharacterOnLoad(msgs: DebugMessage[], roster: SessionCharacterBinding['characters']): DebugMessage[] {
  if (!roster.length) return msgs;
  let changed = false;
  const next = msgs.map((m) => {
    if (m.role !== 'assistant' || m.character) return m;
    const hit = matchSpeakingCharacter(m.content, roster);
    if (!hit) return m;
    changed = true;
    return { ...m, character: hit };
  });
  return changed ? next : msgs;
}

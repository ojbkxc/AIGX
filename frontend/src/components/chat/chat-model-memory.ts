import { getJSON, setJSON } from '../../lib/storage';
import { chatModelMemoryKey } from '../../lib/storage-keys';

export interface ChatModelMemory {
  favorites: string[];
  recent: string[];
}

const MAX_RECENT = 8;
const MAX_FAVORITES = 100;

function clean(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name): name is string => typeof name === 'string' && Boolean(name)))].slice(0, limit);
}

export function readChatModels(owner: string | undefined): ChatModelMemory {
  if (!owner) return { favorites: [], recent: [] };
  const stored = getJSON<Partial<ChatModelMemory> | null>(chatModelMemoryKey(owner), null);
  return {
    favorites: clean(stored?.favorites, MAX_FAVORITES),
    recent: clean(stored?.recent, MAX_RECENT),
  };
}

export function changeChatModels(owner: string, kind: 'favorite' | 'recent', name: string): ChatModelMemory {
  const state = readChatModels(owner);
  if (kind === 'favorite') {
    state.favorites = state.favorites.includes(name)
      ? state.favorites.filter((favorite) => favorite !== name)
      : [name, ...state.favorites].slice(0, MAX_FAVORITES);
  } else {
    state.recent = [name, ...state.recent.filter((recent) => recent !== name)].slice(0, MAX_RECENT);
  }
  setJSON(chatModelMemoryKey(owner), state);
  return state;
}

export function chatModelGroups(models: string[], keyword: string, memory: ChatModelMemory): Array<{
  kind: 'favorites' | 'recent' | 'all' | 'results';
  names: string[];
}> {
  const query = keyword.trim().toLowerCase();
  const pool = new Set(models);
  if (query) return [{ kind: 'results', names: [...pool].filter((name) => name.toLowerCase().includes(query)) }];
  const favorites = memory.favorites.filter((name) => pool.delete(name));
  const recent = memory.recent.filter((name) => pool.delete(name));
  return [{ kind: 'favorites', names: favorites }, { kind: 'recent', names: recent }, { kind: 'all', names: [...pool] }];
}

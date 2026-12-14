import { beforeEach, describe, expect, it } from 'vitest';
import { chatModelMemoryKey } from '../../lib/storage-keys';
import { changeChatModels, chatModelGroups, readChatModels } from './chat-model-memory';

describe('chat model memory', () => {
  beforeEach(() => localStorage.clear());

  it('separates account histories and does not use missing ownership', () => {
    changeChatModels('a', 'favorite', 'one');
    changeChatModels('a', 'recent', 'two');
    changeChatModels('b', 'recent', 'three');
    expect(readChatModels('a')).toEqual({ favorites: ['one'], recent: ['two'] });
    expect(readChatModels('b')).toEqual({ favorites: [], recent: ['three'] });
    expect(readChatModels(undefined)).toEqual({ favorites: [], recent: [] });
    changeChatModels('a', 'favorite', 'one');
    expect(readChatModels('a').favorites).toEqual([]);
  });

  it('only offers catalog entries and never repeats entries across groups', () => {
    localStorage.setItem(chatModelMemoryKey('a'), JSON.stringify({ favorites: ['gone', 'gpt', 'gpt'], recent: ['gpt', 'claude', 'gone'] }));
    const memory = readChatModels('a');
    expect(chatModelGroups(['claude', 'gpt', 'gemini'], '', memory)).toEqual([
      { kind: 'favorites', names: ['gpt'] },
      { kind: 'recent', names: ['claude'] },
      { kind: 'all', names: ['gemini'] },
    ]);
    expect(chatModelGroups(['claude', 'gpt', 'gemini'], ' GPT ', memory)).toEqual([
      { kind: 'results', names: ['gpt'] },
    ]);
  });

  it('bounds recents, keeps newest first and ignores invalid storage', () => {
    localStorage.setItem(chatModelMemoryKey('a'), '{invalid');
    expect(readChatModels('a')).toEqual({ favorites: [], recent: [] });
    for (let i = 0; i < 20; i += 1) changeChatModels('a', 'recent', String(i));
    changeChatModels('a', 'recent', '16');
    expect(readChatModels('a').recent).toEqual(['16', '19', '18', '17', '15', '14', '13', '12']);
  });
});

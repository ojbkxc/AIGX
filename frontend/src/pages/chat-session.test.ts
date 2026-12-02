import { describe, expect, it } from 'vitest';
import { fromPersistedMessage, toPersistedMessage } from './chat-session';
import type { DebugMessage } from '../components/chat/types';

/**
 * 钉住 `extra.character` 的写入/读取双侧转换（R3）。
 *
 * 背景：`fromPersistedMessage` 是白名单防御式读取——只写 extra 不加读取侧，
 * 消息在「落库 → 刷新读回」后会被静默丢弃（整表 replace 抹掉读不出的键）。
 * 这组用例是防回归的第一枚钉子。
 */
describe('chat-session extra.character 往返（R3）', () => {
  it('toPersistedMessage → fromPersistedMessage 的 extra.character 往返不丢', () => {
    const msg: DebugMessage = {
      role: 'assistant',
      content: '今晚的节目还没结束',
      character: { id: 'sample-warm-night', name: '温言', avatar: '🌙' },
    };
    const persisted = toPersistedMessage(msg);
    const back = fromPersistedMessage(persisted as { role: string; content: string; extra?: unknown });
    expect(back.character).toEqual({ id: 'sample-warm-night', name: '温言', avatar: '🌙' });
    expect(back.content).toBe('今晚的节目还没结束');
    expect(back.role).toBe('assistant');
  });

  it('fromPersistedMessage: 坏 extra.character 形状防御式忽略（不 throw）', () => {
    const bad = fromPersistedMessage({ role: 'assistant', content: 'x', extra: { character: '不是对象' } });
    expect(bad.character).toBeUndefined();
    const noName = fromPersistedMessage({ role: 'assistant', content: 'x', extra: { character: { id: 'a' } } });
    expect(noName.character).toBeUndefined();
    const nullish = fromPersistedMessage({ role: 'assistant', content: 'x', extra: { character: null } });
    expect(nullish.character).toBeUndefined();
  });

  it('fromPersistedMessage: 缺 id/avatar 时兜底空串，name 必存', () => {
    const back = fromPersistedMessage({ role: 'assistant', content: 'x', extra: { character: { name: '沈砚' } } });
    expect(back.character).toEqual({ id: '', name: '沈砚', avatar: '' });
  });

  it('无 character 时 msg.character 为 undefined', () => {
    const back = fromPersistedMessage(toPersistedMessage({ role: 'assistant', content: '普通回复' }) as {
      role: string;
      content: string;
      extra?: unknown;
    });
    expect(back.character).toBeUndefined();
  });

  it('写入侧：character.name 非字符串时不写入 extra', () => {
    const persisted = toPersistedMessage({
      role: 'assistant',
      content: 'x',
      character: { id: 'a', name: 123 as unknown as string, avatar: '' },
    });
    const extra = (persisted as { extra?: Record<string, unknown> }).extra;
    expect(extra?.character).toBeUndefined();
  });
});

/**
 * P2-3：文本附件（`files`）随消息落库/读回。此前 `send` 从不设 files、
 * toPersisted/fromPersisted 也不处理 extra.files —— 用户气泡的 chip 恒空，
 * 刷新后更无从核对「我发了哪个文件」。
 */
describe('chat-session extra.files 往返（P2-3）', () => {
  it('toPersistedMessage → fromPersistedMessage 的 extra.files 往返不丢', () => {
    const msg: DebugMessage = {
      role: 'user',
      content: '看看这个配置',
      files: [{ name: 'cred.json', size: 42, text: '{"a":1}' }],
    };
    const persisted = toPersistedMessage(msg);
    const extra = (persisted as { extra?: Record<string, unknown> }).extra;
    expect(Array.isArray(extra?.files)).toBe(true);
    const back = fromPersistedMessage(persisted as { role: string; content: string; extra?: unknown });
    expect(back.files).toEqual([{ name: 'cred.json', size: 42, text: '{"a":1}' }]);
  });

  it('fromPersistedMessage: 坏 files 项逐条丢弃（不整批失败）', () => {
    const back = fromPersistedMessage({
      role: 'user',
      content: 'x',
      extra: { files: [{ name: 'ok.txt', size: 1, text: 'hi' }, { name: 123 }] },
    });
    expect(back.files).toEqual([{ name: 'ok.txt', size: 1, text: 'hi' }]);
  });
});

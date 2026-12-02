import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_PERSONA_KEY,
  PERSONAS_KEY,
  composePersonaBlock,
  getActivePersona,
  loadPersonas,
  savePersonas,
  setActivePersona,
  type Persona,
} from './personas';

function persona(overrides: Partial<Persona> = {}): Persona {
  return { id: 'p1', name: '小明', description: '一名夜班程序员', ...overrides };
}

beforeEach(() => {
  localStorage.clear();
});

describe('personas 存储', () => {
  it('save/load 往返保真', () => {
    savePersonas([persona({ id: 'p1' }), persona({ id: 'p2', name: '小红' })]);
    const back = loadPersonas();
    expect(back).toHaveLength(2);
    expect(back[1]).toEqual({ id: 'p2', name: '小红', description: '一名夜班程序员' });
  });

  it('坏 JSON / 非数组 → []', () => {
    localStorage.setItem(PERSONAS_KEY, '{oops');
    expect(loadPersonas()).toEqual([]);
    localStorage.setItem(PERSONAS_KEY, '{"not":"array"}');
    expect(loadPersonas()).toEqual([]);
  });

  it('坏记录逐条跳过（无 id 的项被丢弃）', () => {
    localStorage.setItem(PERSONAS_KEY, JSON.stringify([{ id: 'ok', name: '好' }, { name: '缺 id' }, null, 42]));
    expect(loadPersonas().map((p) => p.id)).toEqual(['ok']);
  });
});

describe('getActivePersona / setActivePersona', () => {
  it('默认 null；set 后返回对应项', () => {
    expect(getActivePersona()).toBeNull();
    savePersonas([persona({ id: 'p1' }), persona({ id: 'p2', name: '小红' })]);
    setActivePersona('p2');
    expect(getActivePersona()?.name).toBe('小红');
  });

  it('选中的 id 不存在 → null', () => {
    localStorage.setItem(ACTIVE_PERSONA_KEY, 'ghost');
    expect(getActivePersona()).toBeNull();
  });

  it('setActivePersona("") 清除当前', () => {
    savePersonas([persona({ id: 'p1' })]);
    setActivePersona('p1');
    setActivePersona('');
    expect(getActivePersona()).toBeNull();
  });
});

describe('composePersonaBlock', () => {
  it('description 非空 → 返回正文', () => {
    expect(composePersonaBlock(persona({ description: '  夜班程序员  ' }))).toBe('夜班程序员');
  });

  it('description 空 → 空串（不注入）', () => {
    expect(composePersonaBlock(persona({ description: '   ' }))).toBe('');
    expect(composePersonaBlock(persona({ description: '' }))).toBe('');
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_PERSONA_KEY,
  PERSONAS_KEY,
  composePersonaBlock,
  getActivePersona,
  loadPersonas,
  normalizePersona,
  savePersonas,
  setActivePersona,
  type Persona,
} from './personas';

function persona(overrides: Partial<Persona> = {}): Persona {
  return {
    id: 'p1',
    name: '小明',
    identity: '一名夜班程序员',
    personality: '',
    appearance: '',
    relationship: '',
    description: '一名夜班程序员',
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe('personas 存储', () => {
  it('save/load 往返保真', () => {
    savePersonas([persona({ id: 'p1' }), persona({ id: 'p2', name: '小红' })]);
    const back = loadPersonas();
    expect(back).toHaveLength(2);
    expect(back[1]).toEqual(persona({ id: 'p2', name: '小红' }));
  });

  it('四段往返保真（identity/personality/appearance/relationship）', () => {
    const full = persona({
      id: 'p9',
      name: '林夏',
      identity: '插画师',
      personality: '温柔、爱笑',
      appearance: '长卷发、米色毛衣',
      relationship: '与主角是邻居',
      description: '插画师',
    });
    savePersonas([full]);
    expect(loadPersonas()[0]).toEqual(full);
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

describe('normalizePersona 旧数据兼容', () => {
  it('旧 {name, description} → identity 迁移，四段空串兜底', () => {
    const p = normalizePersona({ id: 'old', name: '阿青', description: '书店老板' });
    expect(p).toEqual({
      id: 'old',
      name: '阿青',
      identity: '书店老板',
      personality: '',
      appearance: '',
      relationship: '',
      description: '书店老板',
    });
  });

  it('新记录无 description → description 镜像 identity（不断链）', () => {
    const p = normalizePersona({ id: 'n', name: 'N', identity: '医生' });
    expect(p?.description).toBe('医生');
  });

  it('identity 与 description 都存在 → 各自保留', () => {
    const p = normalizePersona({ id: 'x', name: 'X', identity: '新身份', description: '旧描述' });
    expect(p?.identity).toBe('新身份');
    expect(p?.description).toBe('旧描述');
  });

  it('非对象 / 缺 id → null', () => {
    expect(normalizePersona(null)).toBeNull();
    expect(normalizePersona(42)).toBeNull();
    expect(normalizePersona({ name: '缺 id' })).toBeNull();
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

describe('composePersonaBlock 四段拼装', () => {
  it('四段全填 → 按 身份/性格/外貌/关系 顺序输出短标题', () => {
    const block = composePersonaBlock(
      persona({
        identity: '插画师',
        personality: '温柔',
        appearance: '长卷发',
        relationship: '青梅竹马',
      }),
    );
    expect(block).toBe('身份：插画师\n性格：温柔\n外貌：长卷发\n与角色的关系：青梅竹马');
  });

  it('空段跳过（只输出非空段）', () => {
    const block = composePersonaBlock(persona({ identity: '设计师', personality: '', appearance: '', relationship: '同事' }));
    expect(block).toBe('身份：设计师\n与角色的关系：同事');
  });

  it('四段全空 → 空串（不注入）', () => {
    expect(composePersonaBlock(persona({ identity: '', description: '' }))).toBe('');
  });

  it('仅旧 description（已迁移到 identity）→ 输出身份段', () => {
    const migrated = normalizePersona({ id: 'm', name: 'M', description: '  夜班程序员  ' })!;
    expect(composePersonaBlock(migrated)).toBe('身份：夜班程序员');
  });
});

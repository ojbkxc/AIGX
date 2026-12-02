import { beforeEach, describe, expect, it } from 'vitest';
import {
  DREAMLAND_KEY,
  buildGreeting,
  collectTags,
  composeSystemPrompt,
  filterCharacters,
  fromCharacterCard,
  loadCharacters,
  normalizeCharacter,
  saveCharacters,
  toCharacterCardV2,
  type DreamCharacter,
} from './dreamland';

function card(overrides: Partial<DreamCharacter> = {}): DreamCharacter {
  return normalizeCharacter({
    id: 'c1',
    name: '温言',
    avatar: '',
    tagline: '',
    description: '',
    personality: '',
    scenario: '',
    firstMessage: '',
    exampleDialogue: '',
    systemPrompt: '',
    tags: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });
}

describe('composeSystemPrompt', () => {
  it('按「设定 → 性格 → 场景 → 示例 → 附加」顺序拼装，并固定收口一句保持角色', () => {
    const text = composeSystemPrompt(
      card({
        name: '温言',
        description: '深夜电台主播',
        personality: '温柔',
        scenario: '凌晨的直播间',
        exampleDialogue: '{{char}}: 还没睡吗',
        systemPrompt: '每段不超过 80 字',
      }),
    );
    const order = ['【角色设定】', '【性格】', '【场景】', '【示例对话】', '【附加要求】', '请始终保持「温言」'];
    const positions = order.map((token) => text.indexOf(token));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('空字段不留空标题', () => {
    const text = composeSystemPrompt(card({ name: '甲', description: '只有设定' }));
    expect(text).toContain('【角色设定】');
    expect(text).not.toContain('【性格】');
    expect(text).not.toContain('【示例对话】');
  });

  it('全空时返回空串（调用方据此判断不需要注入）', () => {
    expect(composeSystemPrompt(card({ name: '' }))).toBe('');
  });
});

describe('buildGreeting', () => {
  it('有开场白用开场白，没有给中性占位', () => {
    expect(buildGreeting(card({ firstMessage: '  你来了  ' }))).toBe('你来了');
    expect(buildGreeting(card({ name: '沈砚' }))).toContain('沈砚');
  });
});

describe('character card v2 互转', () => {
  it('导出结构符合 v2 约定', () => {
    const out = toCharacterCardV2(card({ name: '温言', firstMessage: '嗨', tags: ['陪伴'] }));
    expect(out.spec).toBe('chara_card_v2');
    expect(out.spec_version).toBe('2.0');
    expect(out.data?.name).toBe('温言');
    expect(out.data?.first_mes).toBe('嗨');
    expect(out.data?.tags).toEqual(['陪伴']);
  });

  it('导出再导入，内容不丢', () => {
    const origin = card({
      name: '沈砚',
      description: '搭档',
      personality: '毒舌',
      scenario: '天台',
      firstMessage: '穿好',
      exampleDialogue: '{{char}}: 别误会',
      systemPrompt: '短句',
      tags: ['搭档'],
    });
    const back = fromCharacterCard(JSON.parse(JSON.stringify(toCharacterCardV2(origin))));
    expect(back).not.toBeNull();
    expect(back?.name).toBe('沈砚');
    expect(back?.description).toBe('搭档');
    expect(back?.personality).toBe('毒舌');
    expect(back?.scenario).toBe('天台');
    expect(back?.firstMessage).toBe('穿好');
    expect(back?.exampleDialogue).toBe('{{char}}: 别误会');
    expect(back?.systemPrompt).toBe('短句');
    expect(back?.tags).toEqual(['搭档']);
  });

  it('认 v1 平铺形态（老卡直接放顶层）', () => {
    const back = fromCharacterCard({ name: '老卡', description: '顶层字段', first_mes: '你好' });
    expect(back?.name).toBe('老卡');
    expect(back?.description).toBe('顶层字段');
    expect(back?.firstMessage).toBe('你好');
  });

  it('没有名字视为认不出（不造空卡）', () => {
    expect(fromCharacterCard({})).toBeNull();
    expect(fromCharacterCard({ name: '   ' })).toBeNull();
    expect(fromCharacterCard(null)).toBeNull();
    expect(fromCharacterCard('not json')).toBeNull();
  });

  it('同 id 导入可覆盖（不堆重复卡）', () => {
    const first = fromCharacterCard({ id: 'fixed', name: '甲' });
    const second = fromCharacterCard({ id: 'fixed', name: '乙' });
    expect(first?.id).toBe('fixed');
    expect(second?.id).toBe('fixed');
  });
});

describe('filterCharacters / collectTags', () => {
  const items = [
    card({ id: 'a', name: '温言', tagline: '电台主播', tags: ['陪伴', '深夜'] }),
    card({ id: 'b', name: '沈砚', description: '毒舌搭档', tags: ['搭档'] }),
  ];

  it('空条件返回全量', () => {
    expect(filterCharacters(items, '', '')).toHaveLength(2);
  });

  it('按名字/人设/标签搜索（大小写不敏感）', () => {
    expect(filterCharacters(items, '电台', '')).toHaveLength(1);
    expect(filterCharacters(items, '搭档', '').map((c) => c.id)).toEqual(['b']);
    expect(filterCharacters(items, '不存在的词', '')).toHaveLength(0);
  });

  it('标签过滤是精确匹配，不是前缀', () => {
    expect(filterCharacters(items, '', '陪伴')).toHaveLength(1);
    expect(filterCharacters(items, '', '陪')).toHaveLength(0);
  });

  it('标签去重且保持首次出现顺序', () => {
    expect(collectTags(items)).toEqual(['陪伴', '深夜', '搭档']);
  });
});

describe('localStorage 往返', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('存进去能读出来', () => {
    saveCharacters([card({ id: 'x', name: '温言' })]);
    expect(loadCharacters().map((c) => c.id)).toEqual(['x']);
  });

  it('坏记录逐条跳过，不整份丢弃', () => {
    localStorage.setItem(
      DREAMLAND_KEY,
      JSON.stringify([{ id: 'ok', name: '好卡' }, { name: '缺 id' }, null, 42]),
    );
    expect(loadCharacters().map((c) => c.id)).toEqual(['ok']);
  });

  it('非数组/坏 JSON 返回空表', () => {
    localStorage.setItem(DREAMLAND_KEY, '{"not":"array"}');
    expect(loadCharacters()).toEqual([]);
    localStorage.setItem(DREAMLAND_KEY, '{oops');
    expect(loadCharacters()).toEqual([]);
  });

  it('缺字段被补齐成空串，不出现 undefined', () => {
    const only = normalizeCharacter({ id: 'n' } as DreamCharacter);
    expect(only.name).toBe('');
    expect(only.tags).toEqual([]);
    expect(only.createdAt).toBe(0);
  });
});

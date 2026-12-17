import { beforeEach, describe, expect, it } from 'vitest';
import {
  DREAMLAND_KEY,
  EMPTY_CHARACTER,
  SAMPLE_CHARACTERS,
  getSampleCharacterGender,
  getSampleCharacterArtwork,
  missingSampleCharacters,
  SESSION_BINDING_PREFIX,
  applyMacros,
  buildGreeting,
  buildGroupGreeting,
  buildGroupRuntimeSystemPrompt,
  buildRuntimeSystemPrompt,
  clearSessionBinding,
  collectTags,
  composeGroupSystemPrompt,
  composeSystemPrompt,
  duplicateCharacter,
  filterCharacters,
  filterFavorites,
  fromCharacterCard,
  injectDepthPrompts,
  loadCharacters,
  loadSessionBinding,
  matchSpeakingCharacter,
  normalizeCharacter,
  normalizeCharacterBook,
  normalizeDepthPrompt,
  normalizeLoreEntry,
  parseReverseEngineeredCard,
  pickGreeting,
  restartLinePlan,
  resolveSessionSystemPrompt,
  loadCharactersFromServer,
  pushCharacterToServer,
  deleteCharacterOnServer,
  setDefaultOnServer,
  type DreamlandApiLike,
  saveCharacters,
  saveSessionBinding,
  selectLoreEntries,
  toCharacterCardV2,
  toggleFavorite,
  type DreamCharacter,
  type LoreEntry,
  type SessionCharacterBinding,
} from './dreamland';

describe('Dreamland sample portraits', () => {
  it('gives every sample its own bundled human portrait', () => {
    const urls = SAMPLE_CHARACTERS.map((character) => character.avatar);
    expect(urls).toHaveLength(10);
    expect(new Set(urls).size).toBe(10);
    for (const url of urls) expect(url).toMatch(/^\/dreamland\/portraits\/[a-z0-9-]+\.webp$/);
  });

  it('balances the default roster and adds only absent samples', () => {
    const genders = SAMPLE_CHARACTERS.map((character) => getSampleCharacterGender(character.id));
    expect(genders.filter((gender) => gender === 'male')).toHaveLength(5);
    expect(genders.filter((gender) => gender === 'female')).toHaveLength(5);
    expect(getSampleCharacterGender('custom')).toBeNull();
    const oldRoster = SAMPLE_CHARACTERS.slice(0, 8);
    expect(missingSampleCharacters(oldRoster).map((c) => c.id)).toEqual([
      'sample-architect', 'sample-restorer',
    ]);
    expect(missingSampleCharacters(SAMPLE_CHARACTERS)).toEqual([]);
  });

  it('updates the old sample emoji or blank without overwriting a custom image', () => {
    const id = 'sample-warm-night';
    const expected = '/dreamland/portraits/wen-yan.webp';
    expect(normalizeCharacter({ id, avatar: '🌙' }).avatar).toBe(expected);
    expect(normalizeCharacter({ id, avatar: '' }).avatar).toBe(expected);
    expect(normalizeCharacter({ id, avatar: '/my-avatar.png' }).avatar).toBe('/my-avatar.png');
    expect(normalizeCharacter({ id: 'custom', avatar: '🌙' }).avatar).toBe('🌙');
  });

  it('upgrades earlier session rosters without mutating the saved binding', () => {
    const session = 'old-sample-session';
    const key = SESSION_BINDING_PREFIX + session;
    const stored = JSON.stringify({
      characters: [
        { id: 'sample-tea-house', name: '阿棠', avatar: '🍵' },
        { id: 'custom', name: '自定义', avatar: '/custom.png' },
      ],
    });
    localStorage.setItem(key, stored);
    try {
      expect(loadSessionBinding(session)?.characters.map((c) => c.avatar)).toEqual([
        '/dreamland/portraits/a-tang.webp', '/custom.png',
      ]);
      expect(localStorage.getItem(key)).toBe(stored);
    } finally {
      localStorage.removeItem(key);
    }
  });
});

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

/* ─── 批次 1：世界书 ──────────────────────────────────── */

function lore(overrides: Partial<LoreEntry> = {}): LoreEntry {
  return normalizeLoreEntry({
    keys: [],
    content: '',
    insertion_order: 100,
    enabled: true,
    constant: false,
    ...overrides,
  });
}

describe('normalizeLoreEntry', () => {
  it('认 v2 spec 形态（keys/enabled/insertion_order/position 直字段）', () => {
    const e = normalizeLoreEntry({
      keys: ['雨', '雨天'],
      content: '外面下着雨',
      enabled: false,
      insertion_order: 5,
      position: 'after_char',
      case_sensitive: true,
      constant: true,
    });
    expect(e.keys).toEqual(['雨', '雨天']);
    expect(e.content).toBe('外面下着雨');
    expect(e.enabled).toBe(false);
    expect(e.insertion_order).toBe(5);
    expect(e.position).toBe('after_char');
    expect(e.case_sensitive).toBe(true);
    expect(e.constant).toBe(true);
  });

  it('认 ST UI 形态（key/keysecondary/disable/order/数字 position）', () => {
    const e = normalizeLoreEntry({
      key: '猫',
      keysecondary: ['橘猫'],
      disable: true,
      order: 42,
      position: 1,
    });
    expect(e.keys).toEqual(['猫']);
    expect(e.secondary_keys).toEqual(['橘猫']);
    expect(e.enabled).toBe(false); // disable=true → enabled=false
    expect(e.insertion_order).toBe(42); // order 兜底
    expect(e.position).toBe('after_char'); // 数字 1 → after
  });

  it('数字 position 0 → before_char；case_sensitive null → false', () => {
    const e = normalizeLoreEntry({ keys: ['a'], position: 0, case_sensitive: null });
    expect(e.position).toBe('before_char');
    expect(e.case_sensitive).toBe(false);
  });

  it('任意垃圾输入不 throw，兜底为默认值', () => {
    const e = normalizeLoreEntry(null);
    expect(e.keys).toEqual([]);
    expect(e.enabled).toBe(true);
    expect(e.insertion_order).toBe(100);
    expect(e.position).toBe('before_char');
    expect(e.constant).toBe(false);
  });
});

describe('normalizeCharacterBook', () => {
  it('认 entries 数组形态（v2 spec）', () => {
    const book = normalizeCharacterBook({ entries: [{ keys: ['甲'], content: 'x' }], name: '书' });
    expect(book?.entries).toHaveLength(1);
    expect(book?.entries[0].keys).toEqual(['甲']);
    expect(book?.name).toBe('书');
  });

  it('认 entries 对象 map 形态（ST UI 导出）', () => {
    const book = normalizeCharacterBook({ entries: { 0: { key: '乙', content: 'y' }, 1: { key: '丙' } } });
    expect(book?.entries).toHaveLength(2);
    expect(book?.entries.map((e) => e.keys[0])).toEqual(['乙', '丙']);
  });

  it('非对象返回 undefined；空 book 返回 undefined', () => {
    expect(normalizeCharacterBook(null)).toBeUndefined();
    expect(normalizeCharacterBook('x')).toBeUndefined();
    expect(normalizeCharacterBook({})).toBeUndefined();
  });
});

describe('normalizeCharacter 世界书兜底', () => {
  it('老数据 characterBook 任意形状不 throw', () => {
    expect(() => normalizeCharacter({ id: 'x', characterBook: 42 } as unknown as DreamCharacter)).not.toThrow();
    expect(normalizeCharacter({ id: 'x', characterBook: 42 } as unknown as DreamCharacter).characterBook).toBeUndefined();
  });
});

describe('selectLoreEntries', () => {
  const char = (entries: LoreEntry[]): DreamCharacter =>
    card({ characterBook: { entries } });

  it('constant 条目恒注入，无视关键词', () => {
    const entries = [lore({ keys: ['无关'], content: '常驻', constant: true })];
    expect(selectLoreEntries(char(entries), ['完全不相干的话']).map((e) => e.content)).toEqual(['常驻']);
  });

  it('关键词大小写不敏感子串命中', () => {
    const entries = [lore({ keys: ['Rain'], content: '下雨' })];
    expect(selectLoreEntries(char(entries), ['it looks like RAINY today'])).toHaveLength(1);
  });

  it('case_sensitive=true 时区分大小写', () => {
    const entries = [lore({ keys: ['Rain'], content: '下雨', case_sensitive: true })];
    expect(selectLoreEntries(char(entries), ['it is rainy'])).toHaveLength(0);
    expect(selectLoreEntries(char(entries), ['Rain again'])).toHaveLength(1);
  });

  it('空 key 且非 constant 跳过', () => {
    const entries = [lore({ keys: [], content: '无键', constant: false })];
    expect(selectLoreEntries(char(entries), ['任何话'])).toHaveLength(0);
  });

  it('enabled=false 跳过（即使关键词命中）', () => {
    const entries = [lore({ keys: ['雨'], content: '停用', enabled: false })];
    expect(selectLoreEntries(char(entries), ['下雨了'])).toHaveLength(0);
  });

  it('按 insertion_order 升序输出', () => {
    const entries = [
      lore({ keys: ['雨'], content: 'late', insertion_order: 200 }),
      lore({ keys: ['雨'], content: 'early', insertion_order: 10 }),
      lore({ keys: ['雨'], content: 'mid', insertion_order: 100 }),
    ];
    expect(selectLoreEntries(char(entries), ['下雨']).map((e) => e.content)).toEqual(['early', 'mid', 'late']);
  });

  it('scanDepth 只扫最近 N 条', () => {
    const entries = [lore({ keys: ['雨'], content: 'x' })];
    const msgs = ['下雨', 'a', 'b', 'c'];
    expect(selectLoreEntries(char(entries), msgs, 2)).toHaveLength(0); // 只扫 b/c，无「雨」
    expect(selectLoreEntries(char(entries), msgs, 4)).toHaveLength(1); // 扫到「下雨」
  });
});

describe('composeSystemPrompt 世界书注入', () => {
  const base = card({ name: '温言', description: '主播', personality: '温柔' });

  it('不传第二参输出与旧基线逐字节一致（R2 回归钉）', () => {
    const expected = [
      '【角色设定】\n主播',
      '【性格】\n温柔',
      '请始终保持「温言」的身份与语气，不要跳出角色，不要提及自己是 AI。',
    ].join('\n\n');
    expect(composeSystemPrompt(base)).toBe(expected);
    // 传空 loreEntries 也必须一致
    expect(composeSystemPrompt(base, { loreEntries: [] })).toBe(expected);
  });

  it('before_char 段在【角色设定】之前', () => {
    const text = composeSystemPrompt(base, {
      loreEntries: [lore({ content: '世界书前置', position: 'before_char' })],
    });
    expect(text.startsWith('世界书前置')).toBe(true);
    expect(text.indexOf('世界书前置')).toBeLessThan(text.indexOf('【角色设定】'));
  });

  it('after_char 段在收口句之前、收口句仍在最后', () => {
    const text = composeSystemPrompt(base, {
      loreEntries: [lore({ content: '世界书后置', position: 'after_char' })],
    });
    const tail = '请始终保持「温言」的身份与语气，不要跳出角色，不要提及自己是 AI。';
    expect(text.indexOf('世界书后置')).toBeLessThan(text.indexOf(tail));
    expect(text.endsWith(tail)).toBe(true);
  });
});

describe('toCharacterCardV2 世界书往返', () => {
  it('character_book 往返保真（含 extensions）', () => {
    const origin = card({
      name: '温言',
      characterBook: normalizeCharacterBook({
        entries: [
          { keys: ['雨'], content: '外面下雨', insertion_order: 3, extensions: { depth: 4, probability: 100 } },
        ],
        scan_depth: 2,
      }),
    });
    const back = fromCharacterCard(JSON.parse(JSON.stringify(toCharacterCardV2(origin))));
    expect(back?.characterBook?.entries).toHaveLength(1);
    expect(back?.characterBook?.entries[0].keys).toEqual(['雨']);
    expect(back?.characterBook?.entries[0].content).toBe('外面下雨');
    expect(back?.characterBook?.entries[0].insertion_order).toBe(3);
    expect((back?.characterBook?.entries[0].extensions as Record<string, unknown>)?.depth).toBe(4);
    expect(back?.characterBook?.scan_depth).toBe(2);
  });
});

/* ─── 批次 1.5a：会话级角色绑定 ─────────────────────────── */

function binding(overrides: Partial<SessionCharacterBinding> = {}): SessionCharacterBinding {
  return {
    sessionId: 's1',
    characters: [{ id: 'c1', name: '温言', avatar: '🌙' }],
    characterIds: ['c1'],
    systemPrompt: '扮演温言',
    updatedAt: 1,
    ...overrides,
  };
}

describe('SessionCharacterBinding 存储', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('save/load 往返保真', () => {
    saveSessionBinding(binding({ sessionId: 's1', systemPrompt: '甲角色', updatedAt: 42 }));
    const back = loadSessionBinding('s1');
    expect(back?.sessionId).toBe('s1');
    expect(back?.systemPrompt).toBe('甲角色');
    expect(back?.characters).toEqual([{ id: 'c1', name: '温言', avatar: '🌙' }]);
    expect(back?.updatedAt).toBe(42);
  });

  it('坏 JSON 返回 null', () => {
    localStorage.setItem(`${SESSION_BINDING_PREFIX}s1`, '{oops');
    expect(loadSessionBinding('s1')).toBeNull();
  });

  it('两个会话分别绑不同角色，互不串味', () => {
    saveSessionBinding(binding({ sessionId: 's1', systemPrompt: '温言' }));
    saveSessionBinding(binding({ sessionId: 's2', systemPrompt: '沈砚' }));
    expect(loadSessionBinding('s1')?.systemPrompt).toBe('温言');
    expect(loadSessionBinding('s2')?.systemPrompt).toBe('沈砚');
  });

  it('owner writes and deletes never claim, overwrite, or erase an unowned binding', () => {
    const legacyKey = SESSION_BINDING_PREFIX + 's1';
    const legacy = JSON.stringify(binding({ systemPrompt: 'unowned legacy' }));
    localStorage.setItem(legacyKey, legacy);

    expect(loadSessionBinding('s1', 'account-a')).toBeNull();
    expect(saveSessionBinding(binding({ ownerId: 'account-a', systemPrompt: 'account A only' }))).toBe(true);
    expect(saveSessionBinding(binding({ ownerId: 'account-b', systemPrompt: 'account B only' }))).toBe(true);
    expect(loadSessionBinding('s1', 'account-a')?.systemPrompt).toBe('account A only');
    expect(loadSessionBinding('s1', 'account-b')?.systemPrompt).toBe('account B only');
    expect(localStorage.getItem(legacyKey)).toBe(legacy);

    clearSessionBinding('s1', 'account-a');
    expect(loadSessionBinding('s1', 'account-a')).toBeNull();
    expect(loadSessionBinding('s1', 'account-b')?.systemPrompt).toBe('account B only');
    expect(localStorage.getItem(legacyKey)).toBe(legacy);
  });

  it('clearSessionBinding 后 load 返回 null', () => {
    saveSessionBinding(binding({ sessionId: 's1' }));
    clearSessionBinding('s1');
    expect(loadSessionBinding('s1')).toBeNull();
  });
});

describe('resolveSessionSystemPrompt', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('有 binding 时优先用会话级 prompt', () => {
    saveSessionBinding(binding({ sessionId: 's1', systemPrompt: '会话级' }));
    expect(resolveSessionSystemPrompt('s1', { enabled: true, prompt: '全局' })).toBe('会话级');
  });

  it('无 binding 会话回退全局 config', () => {
    expect(resolveSessionSystemPrompt('s-none', { enabled: true, prompt: '全局' })).toBe('全局');
  });

  it('无 binding 且全局未启用 → 空串', () => {
    expect(resolveSessionSystemPrompt('s-none', { enabled: false, prompt: '全局' })).toBe('');
    expect(resolveSessionSystemPrompt('s-none', { enabled: true, prompt: '   ' })).toBe('');
  });

  it('binding 的 systemPrompt 为空时回退全局', () => {
    saveSessionBinding(binding({ sessionId: 's1', systemPrompt: '   ' }));
    expect(resolveSessionSystemPrompt('s1', { enabled: true, prompt: '全局' })).toBe('全局');
  });
});

/* ─── 批次 2a：多角色群聊装配 ─────────────────────────── */

describe('composeGroupSystemPrompt', () => {
  const a = card({ id: 'a', name: '温言', description: '电台主播', personality: '温柔' });
  const b = card({ id: 'b', name: '沈砚', description: '搭档', personality: '毒舌' });

  it('多角色各自段 + 群聊收口句 + 以【角色名】开头约定', () => {
    const text = composeGroupSystemPrompt([a, b]);
    expect(text).toContain('【角色：温言】');
    expect(text).toContain('【角色：沈砚】');
    expect(text).toContain('轮流扮演以上角色');
    expect(text).toContain('以【角色名】开头');
    // 温言段在沈砚段之前（顺序保持入参顺序）
    expect(text.indexOf('【角色：温言】')).toBeLessThan(text.indexOf('【角色：沈砚】'));
  });

  it('空角色列表返回空串', () => {
    expect(composeGroupSystemPrompt([])).toBe('');
  });
});

describe('buildGroupGreeting', () => {
  it('每个角色一段，带【name】前缀', () => {
    const a = card({ id: 'a', name: '温言', firstMessage: '还没睡吗' });
    const b = card({ id: 'b', name: '沈砚', firstMessage: '穿好' });
    const text = buildGroupGreeting([a, b]);
    expect(text).toContain('【温言】还没睡吗');
    expect(text).toContain('【沈砚】穿好');
    expect(text.indexOf('【温言】')).toBeLessThan(text.indexOf('【沈砚】'));
  });
});

/* ─── 批次 3a：多开场白 + 重开计划 ─────────────────────── */

describe('alternateGreetings v2 互转', () => {
  it('导出写数组', () => {
    const out = toCharacterCardV2(card({ name: '甲', alternateGreetings: ['开场二', '开场三'] }));
    expect(out.data?.alternate_greetings).toEqual(['开场二', '开场三']);
  });

  it('fromCharacterCard: alternate_greetings 是 string[] 时读取', () => {
    const back = fromCharacterCard({ name: '甲', alternate_greetings: ['a', 'b'] });
    expect(back?.alternateGreetings).toEqual(['a', 'b']);
  });

  it('fromCharacterCard: alternate_greetings 是单 string 时读取（ST 兼容）', () => {
    const back = fromCharacterCard({ name: '甲', alternate_greetings: '只有一条' });
    expect(back?.alternateGreetings).toEqual(['只有一条']);
  });

  it('normalizeCharacter 缺 alternateGreetings 时兜底为 []', () => {
    expect(normalizeCharacter({ id: 'x' } as DreamCharacter).alternateGreetings).toEqual([]);
  });
});

describe('pickGreeting', () => {
  it('index 0 取 firstMessage', () => {
    expect(pickGreeting(card({ name: '甲', firstMessage: '主开场' }), 0)).toBe('主开场');
  });

  it('index 1..n 取备用开场白', () => {
    const c = card({ name: '甲', firstMessage: '主', alternateGreetings: ['二', '三'] });
    expect(pickGreeting(c, 1)).toBe('二');
    expect(pickGreeting(c, 2)).toBe('三');
  });

  it('越界回退 firstMessage', () => {
    const c = card({ name: '甲', firstMessage: '主', alternateGreetings: ['二'] });
    expect(pickGreeting(c, 99)).toBe('主');
  });
});

describe('restartLinePlan', () => {
  it('返回恰好一条开场白消息 + 正确 binding（不残留旧第 0 条）', () => {
    const c = card({ id: 'c1', name: '温言', firstMessage: '主', alternateGreetings: ['备选'] });
    const plan = restartLinePlan(c, 'new-session', 1);
    expect(plan.messages).toEqual([{ role: 'assistant', content: '备选' }]);
    expect(plan.messages).toHaveLength(1);
    expect(plan.binding.sessionId).toBe('new-session');
    expect(plan.binding.characters).toEqual([{ id: 'c1', name: '温言', avatar: '' }]);
    expect(plan.binding.systemPrompt).toBe(composeSystemPrompt(c));
  });

  it('重开换开场白，角色绑定不变（lead 硬要求：重开后角色不变）', () => {
    const c = card({ id: 'c1', name: '沈砚', firstMessage: '主', alternateGreetings: ['线二', '线三'] });
    const first = restartLinePlan(c, 'session-a', 0);
    const second = restartLinePlan(c, 'session-b', 2);
    // 两条线的角色名册一致（同一角色），开场白不同
    expect(second.binding.characters).toEqual(first.binding.characters);
    expect(first.messages[0].content).toBe('主');
    expect(second.messages[0].content).toBe('线三');
    expect(second.binding.systemPrompt).toBe(first.binding.systemPrompt);
  });
});

describe('matchSpeakingCharacter（群聊自动归属，批 4）', () => {
  const roster = [
    { id: 'a', name: '温言', avatar: '🌙' },
    { id: 'b', name: '沈砚', avatar: '' },
  ];

  it('正文以「角色名：」开头命中（全角冒号）', () => {
    expect(matchSpeakingCharacter('温言：还没睡吗', roster)?.name).toBe('温言');
  });

  it('正文以「角色名:」开头命中（半角冒号）', () => {
    expect(matchSpeakingCharacter('沈砚: 别误会', roster)?.id).toBe('b');
  });

  it('正文以「【角色名】」开头命中（群聊 prompt 约定形态）', () => {
    expect(matchSpeakingCharacter('【温言】（翻页声）还没睡吗', roster)?.name).toBe('温言');
  });

  it('未命中返回 null，不猜测（名字在中间/结尾不算）', () => {
    expect(matchSpeakingCharacter('今天的节目由温言带来', roster)).toBeNull();
    expect(matchSpeakingCharacter('跟温言说句话：', roster)).toBeNull(); // 名字在开头但后面不是冒号
    expect(matchSpeakingCharacter('随便聊聊', roster)).toBeNull();
    expect(matchSpeakingCharacter('', roster)).toBeNull();
  });

  it('空名册/空名字不命中', () => {
    expect(matchSpeakingCharacter('温言：x', [])).toBeNull();
    expect(matchSpeakingCharacter('x', [{ id: '', name: '', avatar: '' }])).toBeNull();
  });
});

/* ─── 批次 6：从对话反推角色卡 ─────────────────────────── */

describe('parseReverseEngineeredCard', () => {
  it('合法 v2 JSON 输出 → 解析成 DreamCharacter', () => {
    const raw = JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '夜航',
        description: '深夜航班的机长',
        personality: '沉稳',
        scenario: '万米高空',
        first_mes: '系好安全带。',
        mes_example: '{{user}}: 到哪了 {{char}}: 还有两小时',
        system_prompt: '短句回答',
        tags: ['飞行'],
      },
    });
    const card = parseReverseEngineeredCard(raw);
    expect(card).not.toBeNull();
    expect(card?.name).toBe('夜航');
    expect(card?.description).toBe('深夜航班的机长');
    expect(card?.personality).toBe('沉稳');
    expect(card?.firstMessage).toBe('系好安全带。');
    expect(card?.tags).toEqual(['飞行']);
  });

  it('解析失败返回 null（不造空卡）', () => {
    expect(parseReverseEngineeredCard('这不是 JSON')).toBeNull();
    expect(parseReverseEngineeredCard('{"name": ""}')).toBeNull(); // 无名卡 = 认不出
    expect(parseReverseEngineeredCard('')).toBeNull();
    expect(parseReverseEngineeredCard('[1,2,3]')).toBeNull();
  });

  it('模型输出含代码围栏（```json）时剥离后解析', () => {
    const body = JSON.stringify({ data: { name: '围栏卡', description: 'x' } });
    expect(parseReverseEngineeredCard(`\`\`\`json\n${body}\n\`\`\``)?.name).toBe('围栏卡');
  });

  it('输出前后带解释文字时截取大括号内解析', () => {
    const body = JSON.stringify({ data: { name: '夹带卡' } });
    const noisy = `好的，这是提取结果：\n${body}\n以上。`;
    expect(parseReverseEngineeredCard(noisy)?.name).toBe('夹带卡');
  });
});

/* ─── 批次 5 前端：服务端权威 + 首帧缓存 ─────────────────── */

describe('loadCharactersFromServer', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('端点可用 → 覆盖缓存并返回 items', async () => {
    const api: DreamlandApiLike = {
      listDreamlandCharacters: async () => ({
        data: [{ id: 's1', name: '服务端角色' }],
        default_id: 's1',
      }),
    };
    const res = await loadCharactersFromServer(api);
    expect(res.available).toBe(true);
    expect(res.items.map((c) => c.id)).toEqual(['s1']);
    expect(res.defaultId).toBe('s1');
    // 已覆盖 localStorage 缓存
    expect(loadCharacters().map((c) => c.id)).toEqual(['s1']);
  });

  it('端点缺失（无方法）→ available:false，缓存保留', async () => {
    saveCharacters([card({ id: 'local', name: '本机' })]);
    const res = await loadCharactersFromServer({});
    expect(res.available).toBe(false);
    expect(loadCharacters().map((c) => c.id)).toEqual(['local']);
  });

  it('端点 404/抛错 → available:false，缓存保留', async () => {
    saveCharacters([card({ id: 'local', name: '本机' })]);
    const api: DreamlandApiLike = {
      listDreamlandCharacters: async () => {
        throw new Error('404');
      },
    };
    const res = await loadCharactersFromServer(api);
    expect(res.available).toBe(false);
    expect(loadCharacters().map((c) => c.id)).toEqual(['local']);
  });

  it('坏记录逐条过滤（无 name 的项被丢弃）', async () => {
    const api: DreamlandApiLike = {
      listDreamlandCharacters: async () => ({
        data: [{ id: 'ok', name: '好' }, { id: 'bad' }, 42],
      }),
    };
    const res = await loadCharactersFromServer(api);
    expect(res.items.map((c) => c.id)).toEqual(['ok']);
  });
});

describe('pushCharacterToServer / delete / setDefault', () => {
  it('端点缺方法时静默不 throw', async () => {
    await expect(pushCharacterToServer({}, card({ id: 'x', name: '甲' }))).resolves.toBe(false);
    await expect(deleteCharacterOnServer({}, 'x')).resolves.toBe(false);
    await expect(setDefaultOnServer({}, 'x')).resolves.toBeUndefined();
  });

  it('端点抛错时静默不 throw（fire-and-forget）', async () => {
    const api: DreamlandApiLike = {
      upsertDreamlandCharacter: async () => { throw new Error('boom'); },
      deleteDreamlandCharacter: async () => { throw new Error('boom'); },
      setDefaultDreamlandCharacter: async () => { throw new Error('boom'); },
    };
    await expect(pushCharacterToServer(api, card({ id: 'x', name: '甲' }))).resolves.toBe(false);
    await expect(deleteCharacterOnServer(api, 'x')).resolves.toBe(false);
    await expect(setDefaultOnServer(api, 'x')).resolves.toBeUndefined();
  });

  it('端点可用时把卡推上去', async () => {
    let pushed: unknown = null;
    const api: DreamlandApiLike = {
      upsertDreamlandCharacter: async (c) => { pushed = c; return { success: true }; },
    };
    const c = card({ id: 'x', name: '甲' });
    await expect(pushCharacterToServer(api, c)).resolves.toBe(true);
    await expect(deleteCharacterOnServer({ deleteDreamlandCharacter: async () => ({ success: false }) }, c.id)).resolves.toBe(false);
    expect((pushed as DreamCharacter).id).toBe('x');
  });
});

/* ─── A1：字段保真（v2 全字段 + extensions 合并 + v3 识别）────── */

describe('A1 · normalizeCharacter 新字段兜底', () => {
  it('缺新字段时给默认值（talkativeness 0.5 / favorite false / 数组空 / 字符串空）', () => {
    const c = normalizeCharacter({ id: 'x', name: '甲' });
    expect(c.postHistoryInstructions).toBe('');
    expect(c.creatorNotes).toBe('');
    expect(c.creator).toBe('');
    expect(c.characterVersion).toBe('');
    expect(c.groupOnlyGreetings).toEqual([]);
    expect(c.talkativeness).toBe(0.5);
    expect(c.favorite).toBe(false);
    expect(c.nickname).toBeUndefined();
    expect(c.depthPrompt).toBeUndefined();
    expect(c.extensions).toBeUndefined();
    expect(c.cardExtras).toBeUndefined();
  });

  it('老数据无新字段不 throw', () => {
    expect(() => normalizeCharacter({ id: 'old', name: '老卡' })).not.toThrow();
  });

  it('EMPTY_CHARACTER 含新字段默认值', () => {
    expect(EMPTY_CHARACTER.postHistoryInstructions).toBe('');
    expect(EMPTY_CHARACTER.creatorNotes).toBe('');
    expect(EMPTY_CHARACTER.creator).toBe('');
    expect(EMPTY_CHARACTER.characterVersion).toBe('');
    expect(EMPTY_CHARACTER.groupOnlyGreetings).toEqual([]);
    expect(EMPTY_CHARACTER.talkativeness).toBe(0.5);
    expect(EMPTY_CHARACTER.favorite).toBe(false);
  });

  it('talkativeness 夹到 [0,1]；非数字回落 0.5', () => {
    expect(normalizeCharacter({ id: 'x', talkativeness: 1.7 }).talkativeness).toBe(1);
    expect(normalizeCharacter({ id: 'x', talkativeness: -2 }).talkativeness).toBe(0);
    expect(normalizeCharacter({ id: 'x', talkativeness: Number.NaN }).talkativeness).toBe(0.5);
  });
});

describe('A1 · normalizeDepthPrompt', () => {
  it('对象归一；role 仅三态否则 system；depth 非数字回落 4', () => {
    expect(normalizeDepthPrompt({ prompt: 'X', depth: 2, role: 'user' })).toEqual({ prompt: 'X', depth: 2, role: 'user' });
    expect(normalizeDepthPrompt({ prompt: 'X' })).toEqual({ prompt: 'X', depth: 4, role: 'system' });
    expect(normalizeDepthPrompt({ prompt: 'X', role: 'bogus' })?.role).toBe('system');
    expect(normalizeDepthPrompt({ prompt: 'X', depth: Number.NaN })?.depth).toBe(4);
  });

  it('非对象返回 undefined', () => {
    expect(normalizeDepthPrompt(null)).toBeUndefined();
    expect(normalizeDepthPrompt('x')).toBeUndefined();
    expect(normalizeDepthPrompt(42)).toBeUndefined();
    expect(normalizeDepthPrompt([])).toBeUndefined();
  });
});

describe('A1 · fromCharacterCard 读全字段', () => {
  it('读 post_history_instructions / creator_notes / creator / character_version', () => {
    const c = fromCharacterCard({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '甲',
        post_history_instructions: '历史后指令',
        creator_notes: '作者备注',
        creator: '原作者',
        character_version: '2.3',
      },
    });
    expect(c?.postHistoryInstructions).toBe('历史后指令');
    expect(c?.creatorNotes).toBe('作者备注');
    expect(c?.creator).toBe('原作者');
    expect(c?.characterVersion).toBe('2.3');
  });

  it('读 extensions.depth_prompt / talkativeness / fav，其余扩展键保真', () => {
    const c = fromCharacterCard({
      data: {
        name: '乙',
        extensions: {
          depth_prompt: { prompt: '深处', depth: 2, role: 'assistant' },
          talkativeness: 0.8,
          fav: true,
          world: '某世界书',
          regex_scripts: [{ scriptName: 'r' }],
        },
      },
    });
    expect(c?.depthPrompt).toEqual({ prompt: '深处', depth: 2, role: 'assistant' });
    expect(c?.talkativeness).toBe(0.8);
    expect(c?.favorite).toBe(true);
    expect(c?.extensions?.world).toBe('某世界书');
    expect(Array.isArray(c?.extensions?.regex_scripts)).toBe(true);
  });

  it('读 v3 group_only_greetings / nickname，spec_version 3.0 也能读', () => {
    const c = fromCharacterCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        name: '丙',
        group_only_greetings: ['群聊开场一', '群聊开场二'],
        nickname: '小丙',
      },
    });
    expect(c?.name).toBe('丙');
    expect(c?.groupOnlyGreetings).toEqual(['群聊开场一', '群聊开场二']);
    expect(c?.nickname).toBe('小丙');
  });

  it('v3 顶层未知字段收进 cardExtras（source/creation_date…）', () => {
    const c = fromCharacterCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: '丁', source: ['url'], creation_date: 123, creator_notes_multilingual: { en: 'x' } },
    });
    expect(c?.cardExtras?.source).toEqual(['url']);
    expect(c?.cardExtras?.creation_date).toBe(123);
    expect(c?.cardExtras?.creator_notes_multilingual).toEqual({ en: 'x' });
    // 已知字段不进 cardExtras
    expect(c?.cardExtras?.name).toBeUndefined();
  });

  it('导入时原卡 creator 有值 → 原样保留（不在导入阶段回落）', () => {
    const c = fromCharacterCard({ data: { name: '戊', creator: '真作者' } });
    expect(c?.creator).toBe('真作者');
  });
});

describe('A1 · toCharacterCardV2 写真实字段', () => {
  it('写真实 post_history_instructions / creator_notes / creator / character_version（不再硬编码）', () => {
    const out = toCharacterCardV2(card({
      name: '甲',
      postHistoryInstructions: 'PHI',
      creatorNotes: '备注',
      creator: '作者',
      characterVersion: '3.1',
    }));
    expect(out.data?.post_history_instructions).toBe('PHI');
    expect(out.data?.creator_notes).toBe('备注');
    expect(out.data?.creator).toBe('作者');
    expect(out.data?.character_version).toBe('3.1');
  });

  it('creator / character_version 为空时回落（仅导出阶段）', () => {
    const out = toCharacterCardV2(card({ name: '甲' }));
    expect(out.data?.creator).toBe('AIGX 心动梦境');
    expect(out.data?.character_version).toBe('1.0');
  });

  it('extensions 合并 dreamland_* 且保留未知键（不整体覆盖）', () => {
    const out = toCharacterCardV2(card({
      name: '甲',
      tagline: '一句话',
      avatar: '🌙',
      talkativeness: 0.7,
      favorite: true,
      extensions: { world: 'W', custom: { a: 1 } },
      depthPrompt: { prompt: 'D', depth: 3, role: 'user' },
    }));
    const ext = out.data?.extensions as Record<string, unknown>;
    expect(ext.world).toBe('W');
    expect(ext.custom).toEqual({ a: 1 });
    expect(ext.dreamland_tagline).toBe('一句话');
    expect(ext.dreamland_avatar).toBe('🌙');
    expect(ext.talkativeness).toBe(0.7);
    expect(ext.fav).toBe(true);
    expect(ext.depth_prompt).toEqual({ prompt: 'D', depth: 3, role: 'user' });
  });

  it('写 group_only_greetings / nickname', () => {
    const out = toCharacterCardV2(card({ name: '甲', groupOnlyGreetings: ['g1'], nickname: '小甲' }));
    expect(out.data?.group_only_greetings).toEqual(['g1']);
    expect(out.data?.nickname).toBe('小甲');
  });
});

describe('A1 · 往返保真', () => {
  it('v2 卡导出再导入，新字段与 extensions 未知键不丢', () => {
    const origin = card({
      name: '温言',
      postHistoryInstructions: 'PHI',
      creatorNotes: '备注',
      creator: '作者',
      characterVersion: '2.0',
      talkativeness: 0.6,
      favorite: true,
      extensions: { world: '某世界', pygmalion_id: 'abc' },
      depthPrompt: { prompt: '深处', depth: 2, role: 'assistant' },
    });
    const back = fromCharacterCard(JSON.parse(JSON.stringify(toCharacterCardV2(origin))));
    expect(back?.postHistoryInstructions).toBe('PHI');
    expect(back?.creatorNotes).toBe('备注');
    expect(back?.creator).toBe('作者');
    expect(back?.characterVersion).toBe('2.0');
    expect(back?.talkativeness).toBe(0.6);
    expect(back?.favorite).toBe(true);
    expect(back?.extensions?.world).toBe('某世界');
    expect(back?.extensions?.pygmalion_id).toBe('abc');
    expect(back?.depthPrompt).toEqual({ prompt: '深处', depth: 2, role: 'assistant' });
  });

  it('v3 卡（含 group_only_greetings/nickname/cardExtras）导入导出不丢', () => {
    const back = fromCharacterCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        name: '丙',
        group_only_greetings: ['g1', 'g2'],
        nickname: '小丙',
        source: ['https://x'],
        creation_date: 999,
      },
    });
    expect(back?.groupOnlyGreetings).toEqual(['g1', 'g2']);
    expect(back?.nickname).toBe('小丙');
    expect(back?.cardExtras?.source).toEqual(['https://x']);
    expect(back?.cardExtras?.creation_date).toBe(999);
    // 再导出 → cardExtras 写回 data 顶层
    const out = toCharacterCardV2(back as DreamCharacter);
    expect(out.data?.group_only_greetings).toEqual(['g1', 'g2']);
    expect(out.data?.nickname).toBe('小丙');
    expect(out.data?.source).toEqual(['https://x']);
    expect(out.data?.creation_date).toBe(999);
  });
});

/* ─── A2：运行时动态注入基座（宏 / 世界书 / depth_prompt）────────── */

describe('A2 · SessionCharacterBinding characterIds', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('characterIds 往返保真', () => {
    saveSessionBinding(binding({ sessionId: 's1', characterIds: ['a', 'b'] }));
    expect(loadSessionBinding('s1')?.characterIds).toEqual(['a', 'b']);
  });

  it('老 binding 无 characterIds → 默认 []', () => {
    localStorage.setItem(
      `${SESSION_BINDING_PREFIX}s1`,
      JSON.stringify({ sessionId: 's1', characters: [{ id: 'a', name: '甲', avatar: '' }], systemPrompt: 'x', updatedAt: 1 }),
    );
    expect(loadSessionBinding('s1')?.characterIds).toEqual([]);
  });
});

describe('A2 · applyMacros', () => {
  it('{{user}}→名字；空名→「你」；{{char}}→角色名', () => {
    expect(applyMacros('你好 {{user}}，我是 {{char}}', { user: '小明', char: '温言' })).toBe('你好 小明，我是 温言');
    expect(applyMacros('{{user}} 来了', { user: '', char: '温言' })).toBe('你 来了');
    expect(applyMacros('{{user}} 来了', { user: '   ', char: '温言' })).toBe('你 来了');
  });

  it('大小写不敏感，非宏原样保留', () => {
    expect(applyMacros('{{USER}} 与 {{Char}}', { user: 'A', char: 'B' })).toBe('A 与 B');
    expect(applyMacros('没有宏 {{other}}', { user: 'A', char: 'B' })).toBe('没有宏 {{other}}');
  });
});

describe('A2 · buildRuntimeSystemPrompt', () => {
  const withLore = card({
    name: '温言',
    description: '主播',
    personality: '温柔',
    characterBook: normalizeCharacterBook({
      entries: [
        { keys: ['雨'], content: '世界书前置', position: 'before_char', insertion_order: 1 },
        { keys: ['雨'], content: '世界书后置', position: 'after_char', insertion_order: 2 },
      ],
    }),
  });

  it('按最近消息注入 lore（before_char 在前 / after_char 在收口前）', () => {
    const text = buildRuntimeSystemPrompt(withLore, ['外面下雨了']);
    expect(text.indexOf('世界书前置')).toBeLessThan(text.indexOf('【角色设定】'));
    expect(text.indexOf('世界书后置')).toBeLessThan(text.indexOf('请始终保持「温言」'));
  });

  it('无 lore 命中时与 composeSystemPrompt(card) 一致', () => {
    expect(buildRuntimeSystemPrompt(withLore, ['完全无关的话'])).toBe(composeSystemPrompt(withLore));
  });

  it('宏替换应用到段正文', () => {
    const c = card({ name: '温言', description: '你在等 {{user}}' });
    expect(buildRuntimeSystemPrompt(c, [], { macros: { user: '小明', char: '温言' } })).toContain('你在等 小明');
  });
});

describe('A2 · buildGroupRuntimeSystemPrompt', () => {
  it('每角色自带 lore 各自选 + 群聊收口', () => {
    const a = card({
      id: 'a',
      name: '温言',
      description: '主播',
      characterBook: normalizeCharacterBook({ entries: [{ keys: ['雨'], content: '温言的世界书' }] }),
    });
    const b = card({ id: 'b', name: '沈砚', description: '搭档' });
    const text = buildGroupRuntimeSystemPrompt([a, b], ['下雨了']);
    expect(text).toContain('【角色：温言】');
    expect(text).toContain('【角色：沈砚】');
    expect(text).toContain('温言的世界书');
    expect(text).toContain('以【角色名】开头');
  });
});

describe('A2 · injectDepthPrompts', () => {
  const hist = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ];

  it('有 depth_prompt 时在 len-depth 处插入 {role,content}', () => {
    const c = card({ name: '甲', depthPrompt: { prompt: '深处', depth: 2, role: 'system' } });
    const out = injectDepthPrompts(hist, [c]);
    expect(out).toHaveLength(4);
    expect(out[1]).toEqual({ role: 'system', content: '深处' }); // len(3)-depth(2)=1
    expect(out[0]).toEqual(hist[0]);
    expect(out[3]).toEqual(hist[2]);
  });

  it('depth=0 → 追加末尾', () => {
    const c = card({ name: '甲', depthPrompt: { prompt: '末尾', depth: 0, role: 'user' } });
    const out = injectDepthPrompts(hist, [c]);
    expect(out[out.length - 1]).toEqual({ role: 'user', content: '末尾' });
  });

  it('depth 越界 clamp 到 [0,len]', () => {
    const c = card({ name: '甲', depthPrompt: { prompt: '超深', depth: 999, role: 'system' } });
    const out = injectDepthPrompts(hist, [c]);
    expect(out).toHaveLength(4);
    expect(out[0]).toEqual({ role: 'system', content: '超深' }); // clamp 到头部
  });

  it('无 depth_prompt 时返回原数组逐元素相等（不改动，逐字节不变）', () => {
    const c = card({ name: '甲' });
    const out = injectDepthPrompts(hist, [c]);
    expect(out).toBe(hist); // 同一引用
    expect(out).toEqual(hist);
  });

  it('role=user/assistant/system 三态原样写入', () => {
    for (const role of ['user', 'assistant', 'system'] as const) {
      const c = card({ name: '甲', depthPrompt: { prompt: 'x', depth: 1, role } });
      expect(injectDepthPrompts(hist, [c])[2].role).toBe(role);
    }
  });

  it('群聊多角色逐卡各注入一条', () => {
    const a = card({ id: 'a', name: '甲', depthPrompt: { prompt: 'A', depth: 1, role: 'system' } });
    const b = card({ id: 'b', name: '乙', depthPrompt: { prompt: 'B', depth: 2, role: 'system' } });
    const out = injectDepthPrompts(hist, [a, b]);
    expect(out).toHaveLength(5);
    expect(out.filter((m) => m.content === 'A')).toHaveLength(1);
    expect(out.filter((m) => m.content === 'B')).toHaveLength(1);
  });

  it('宏替换应用到注入正文', () => {
    const c = card({ name: '甲', depthPrompt: { prompt: '为 {{user}} 注入', depth: 0, role: 'system' } });
    const out = injectDepthPrompts(hist, [c], { macros: { user: '小明', char: '甲' } });
    expect(out[out.length - 1].content).toBe('为 小明 注入');
  });
});

describe('A2 · composeSystemPrompt 宏/人设（R2 字节一致钉）', () => {
  const base = card({ name: '温言', description: '主播', personality: '温柔' });

  it('不传 macros/persona 时输出与旧基线逐字节一致（R2 仍绿）', () => {
    const expected = [
      '【角色设定】\n主播',
      '【性格】\n温柔',
      '请始终保持「温言」的身份与语气，不要跳出角色，不要提及自己是 AI。',
    ].join('\n\n');
    expect(composeSystemPrompt(base)).toBe(expected);
    expect(composeSystemPrompt(base, { loreEntries: [] })).toBe(expected);
  });

  it('传旧 persona（仅 description）时输出与旧基线逐字节一致（兼容钉）', () => {
    const c = card({ name: '温言', scenario: '深夜直播间' });
    const text = composeSystemPrompt(c, { persona: { name: '小明', description: '一名夜班程序员' } });
    expect(text).toContain('【用户人设】\n一名夜班程序员');
    expect(text.indexOf('【场景】')).toBeLessThan(text.indexOf('【用户人设】'));
  });

  it('传四段 persona 时输出含各段标题（身份/性格/外貌/关系）', () => {
    const c = card({ name: '温言', scenario: '深夜直播间' });
    const text = composeSystemPrompt(c, {
      persona: {
        name: '林夏',
        identity: '插画师',
        personality: '温柔爱笑',
        appearance: '长卷发',
        relationship: '邻居',
      },
    });
    expect(text).toContain(
      '【用户人设】\n身份：插画师\n性格：温柔爱笑\n外貌：长卷发\n与角色的关系：邻居',
    );
    expect(text.indexOf('【场景】')).toBeLessThan(text.indexOf('【用户人设】'));
  });

  it('四段含空段时跳过该段（不出现空标题）', () => {
    const c = card({ name: '温言' });
    const text = composeSystemPrompt(c, {
      persona: { name: '林夏', identity: '医生', personality: '', appearance: '', relationship: '同事' },
    });
    expect(text).toContain('身份：医生\n与角色的关系：同事');
    expect(text).not.toContain('性格：');
    expect(text).not.toContain('外貌：');
  });

  it('persona 四段与 description 全空时不追加段（逐字节=基线，正控）', () => {
    const empty = composeSystemPrompt(base, {
      persona: { name: '小明', identity: '', personality: '', appearance: '', relationship: '', description: '  ' },
    });
    expect(empty).toBe(composeSystemPrompt(base));
    // 正控：同结构但填一段 → 确实注入（证明上面的相等不是因为段永远不注入）
    const filled = composeSystemPrompt(base, { persona: { name: '小明', identity: '医生' } });
    expect(filled).not.toBe(composeSystemPrompt(base));
    expect(filled).toContain('【用户人设】\n身份：医生');
  });
});

/* ─── A5：群聊 v3 字段（group_only_greetings / talkativeness / nickname）── */

describe('A5 · group_only_greetings', () => {
  it('buildGroupGreeting: 有 groupOnlyGreetings 用其首条，无则回退 firstMessage', () => {
    const a = card({ id: 'a', name: '温言', firstMessage: '主开场', groupOnlyGreetings: ['群聊专属', '第二条'] });
    const b = card({ id: 'b', name: '沈砚', firstMessage: '穿好' });
    const text = buildGroupGreeting([a, b]);
    expect(text).toContain('【温言】群聊专属');
    expect(text).not.toContain('主开场');
    expect(text).toContain('【沈砚】穿好');
  });

  it('空 groupOnlyGreetings 回退 firstMessage', () => {
    const a = card({ id: 'a', name: '温言', firstMessage: '主开场', groupOnlyGreetings: [] });
    expect(buildGroupGreeting([a])).toBe('【温言】主开场');
  });

  it('toCharacterCardV2 group_only_greetings 往返', () => {
    const out = toCharacterCardV2(card({ name: '甲', groupOnlyGreetings: ['g1', 'g2'] }));
    expect(out.data?.group_only_greetings).toEqual(['g1', 'g2']);
    const back = fromCharacterCard(JSON.parse(JSON.stringify(out)));
    expect(back?.groupOnlyGreetings).toEqual(['g1', 'g2']);
  });
});

describe('A5 · talkativeness', () => {
  it('composeGroupSystemPrompt 每角色段含发言倾向数值', () => {
    const a = card({ id: 'a', name: '温言', description: '主播', talkativeness: 0.8 });
    const b = card({ id: 'b', name: '沈砚', description: '搭档', talkativeness: 0.2 });
    const text = composeGroupSystemPrompt([a, b]);
    expect(text).toContain('发言倾向：0.80');
    expect(text).toContain('发言倾向：0.20');
    // 温言的倾向在其段内、沈砚段之前
    expect(text.indexOf('发言倾向：0.80')).toBeLessThan(text.indexOf('【角色：沈砚】'));
  });

  it('normalizeCharacter: talkativeness clamp 到 0..1；缺失默认 0.5', () => {
    expect(normalizeCharacter({ id: 'x', talkativeness: 5 }).talkativeness).toBe(1);
    expect(normalizeCharacter({ id: 'x', talkativeness: -1 }).talkativeness).toBe(0);
    expect(normalizeCharacter({ id: 'x' }).talkativeness).toBe(0.5);
  });
});

describe('A5 · nickname', () => {
  it('applyMacros: nickname 存在时 {{char}}→nickname', () => {
    expect(applyMacros('我是 {{char}}', { user: '你', char: '温言', nickname: '小温' })).toBe('我是 小温');
  });

  it('applyMacros: 无 nickname 时 {{char}}→名字', () => {
    expect(applyMacros('我是 {{char}}', { user: '你', char: '温言' })).toBe('我是 温言');
  });

  it('fromCharacterCard: v3 nickname 读取', () => {
    expect(fromCharacterCard({ spec_version: '3.0', data: { name: '丙', nickname: '小丙' } })?.nickname).toBe('小丙');
  });
});

/* ─── A6：收藏 / 复制 / 只看收藏 ─────────────────────────── */

describe('A6 · duplicateCharacter', () => {
  it('新 id、名字加「副本」、其余字段一致、时间戳刷新', () => {
    const origin = card({
      id: 'orig',
      name: '温言',
      description: '主播',
      tags: ['陪伴'],
      createdAt: 100,
      updatedAt: 100,
    });
    const copy = duplicateCharacter(origin);
    expect(copy.id).not.toBe('orig');
    expect(copy.name).toBe('温言（副本）');
    expect(copy.description).toBe('主播');
    expect(copy.tags).toEqual(['陪伴']);
    expect(copy.createdAt).toBeGreaterThan(100);
    expect(copy.updatedAt).toBeGreaterThan(100);
  });

  it('深拷贝：副本的 characterBook 不共享原卡引用', () => {
    const origin = card({
      id: 'orig',
      name: '温言',
      characterBook: normalizeCharacterBook({ entries: [{ keys: ['雨'], content: 'x' }] }),
    });
    const copy = duplicateCharacter(origin);
    copy.characterBook!.entries[0].content = '改了';
    expect(origin.characterBook!.entries[0].content).toBe('x');
  });
});

describe('A6 · toggleFavorite / filterFavorites', () => {
  it('切换布尔并返回新数组（不改原数组）', () => {
    const items = [card({ id: 'a', name: '甲' }), card({ id: 'b', name: '乙' })];
    const next = toggleFavorite(items, 'a');
    expect(next).not.toBe(items);
    expect(next.find((c) => c.id === 'a')?.favorite).toBe(true);
    expect(items.find((c) => c.id === 'a')?.favorite).toBe(false); // 原数组不变
    // 再切一次翻回来
    expect(toggleFavorite(next, 'a').find((c) => c.id === 'a')?.favorite).toBe(false);
  });

  it('只看收藏筛选：只保留 favorite=true', () => {
    const items = [card({ id: 'a', name: '甲', favorite: true }), card({ id: 'b', name: '乙' })];
    expect(filterFavorites(items).map((c) => c.id)).toEqual(['a']);
  });
});

describe('内置角色立绘', () => {
  it('只对原装头像使用配套立绘，自定义图和自定义角色不被替换', () => {
    const stock = SAMPLE_CHARACTERS[0];
    expect(getSampleCharacterArtwork(stock)).toBe('/dreamland/artwork/wen-yan.webp');
    expect(getSampleCharacterArtwork({ ...stock, avatar: '/custom.webp' })).toBeUndefined();
    expect(getSampleCharacterArtwork({ ...stock, id: 'custom' })).toBeUndefined();
    expect(getSampleCharacterArtwork({ ...stock, id: '__proto__' })).toBeUndefined();
    expect(new Set(SAMPLE_CHARACTERS.map(getSampleCharacterArtwork)).size).toBe(10);
  });
});

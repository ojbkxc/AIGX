import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PATTERN_LEN,
  REGEX_PRESETS_KEY,
  applyRegexPresets,
  compilePreset,
  createPreset,
  getRegexPresets,
  invalidateRegexPresetsCache,
  loadRegexPresets,
  normalizeFlags,
  removePreset,
  saveRegexPresets,
  setPresetEnabled,
  upsertPreset,
  type RegexPreset,
} from './regex-presets';

function preset(overrides: Partial<RegexPreset> = {}): RegexPreset {
  return createPreset({ id: 'p1', name: 'p', find: 'a', replace: 'b', ...overrides });
}

beforeEach(() => {
  localStorage.clear();
  invalidateRegexPresetsCache();
});

describe('normalizeFlags', () => {
  it('保留白名单子集并强制补 g', () => {
    expect(normalizeFlags('')).toBe('g');
    expect(normalizeFlags('i')).toBe('ig');
    expect(normalizeFlags('gimsuy')).toBe('gimsuy');
  });

  it('丢弃非法标志（含注入风险字符）', () => {
    // d / v / x 不在白名单；空格与符号也丢弃
    expect(normalizeFlags('d v x')).toBe('g');
    expect(normalizeFlags('g!@#i')).toBe('gi');
  });
});

describe('compilePreset', () => {
  it('合法正则编译成功', () => {
    const { re, error } = compilePreset(preset({ find: 'a+' }));
    expect(error).toBeNull();
    expect(re).toBeInstanceOf(RegExp);
    expect(re?.flags).toContain('g');
  });

  it('坏正则返回 invalid 不抛', () => {
    expect(() => compilePreset(preset({ find: '(' }))).not.toThrow();
    const { re, error } = compilePreset(preset({ find: '(' }));
    expect(re).toBeNull();
    expect(error).toBe('invalid');
  });

  it('超长 pattern 返回 too-long', () => {
    const { re, error } = compilePreset(preset({ find: 'a'.repeat(MAX_PATTERN_LEN + 1) }));
    expect(re).toBeNull();
    expect(error).toBe('too-long');
  });

  it('恰好 MAX_PATTERN_LEN 仍可编译', () => {
    const { error } = compilePreset(preset({ find: 'a'.repeat(MAX_PATTERN_LEN) }));
    expect(error).toBeNull();
  });
});

describe('applyRegexPresets · 应用与不应用', () => {
  it('正常替换（find→replace）', () => {
    const list = [preset({ find: 'foo', replace: 'bar', scope: 'send' })];
    expect(applyRegexPresets('foo foo', 'send', list)).toBe('bar bar');
  });

  it('$1 捕获回填', () => {
    const list = [preset({ find: '(\\d+)元', replace: '[$1]', scope: 'receive' })];
    expect(applyRegexPresets('价格 99元', 'receive', list)).toBe('价格 [99]');
  });

  it('disabled 预设不应用', () => {
    const list = [preset({ find: 'a', replace: 'X', enabled: false, scope: 'send' })];
    expect(applyRegexPresets('aaa', 'send', list)).toBe('aaa');
  });

  it('空 find 跳过（避免把整串替换）', () => {
    const list = [preset({ find: '', replace: 'X', scope: 'send' })];
    expect(applyRegexPresets('abc', 'send', list)).toBe('abc');
  });

  it('空输入原样返回', () => {
    const list = [preset({ find: 'a', replace: 'b', scope: 'send' })];
    expect(applyRegexPresets('', 'send', list)).toBe('');
  });

  it('无匹配 → 原样返回', () => {
    const list = [preset({ find: 'zzz', replace: 'y', scope: 'send' })];
    expect(applyRegexPresets('abc', 'send', list)).toBe('abc');
  });
});

describe('applyRegexPresets · scope 隔离', () => {
  it('只应用匹配 scope 的预设', () => {
    const list = [
      preset({ id: 's', find: 'x', replace: 'S', scope: 'send' }),
      preset({ id: 'r', find: 'x', replace: 'R', scope: 'receive' }),
      preset({ id: 'd', find: 'x', replace: 'D', scope: 'display' }),
    ];
    expect(applyRegexPresets('x', 'send', list)).toBe('S');
    expect(applyRegexPresets('x', 'receive', list)).toBe('R');
    expect(applyRegexPresets('x', 'display', list)).toBe('D');
  });
});

describe('applyRegexPresets · 多预设顺序', () => {
  it('按列表顺序逐条链式替换', () => {
    const list = [
      preset({ id: '1', find: 'a', replace: 'b', scope: 'send' }),
      preset({ id: '2', find: 'b', replace: 'c', scope: 'send' }),
    ];
    // a → b → c（顺序敏感：若反序则 a 停在 b）
    expect(applyRegexPresets('a', 'send', list)).toBe('c');
  });

  it('坏正则夹在中间不影响其它预设', () => {
    const list = [
      preset({ id: '1', find: 'a', replace: 'A', scope: 'send' }),
      preset({ id: 'bad', find: '(', replace: 'X', scope: 'send' }),
      preset({ id: '3', find: 'A', replace: 'Z', scope: 'send' }),
    ];
    expect(applyRegexPresets('a', 'send', list)).toBe('Z');
  });
});

describe('applyRegexPresets · 坏正则/超长不崩', () => {
  it('全部是坏正则 → 原样返回，不 throw', () => {
    const list = [
      preset({ id: 'bad1', find: '(', replace: 'X', scope: 'send' }),
      preset({ id: 'bad2', find: '[', replace: 'Y', scope: 'send' }),
    ];
    expect(() => applyRegexPresets('abc', 'send', list)).not.toThrow();
    expect(applyRegexPresets('abc', 'send', list)).toBe('abc');
  });

  it('超长 pattern 的预设被跳过，其余照常', () => {
    const list = [
      preset({ id: 'long', find: 'a'.repeat(MAX_PATTERN_LEN + 1), replace: 'X', scope: 'send' }),
      preset({ id: 'ok', find: 'b', replace: 'B', scope: 'send' }),
    ];
    expect(applyRegexPresets('ab', 'send', list)).toBe('aB');
  });
});

describe('applyRegexPresets · 大输入护栏', () => {
  it('receive/display 超长输入直接跳过（不应用）', () => {
    const list = [preset({ find: 'a', replace: 'b', scope: 'receive' })];
    const big = 'a'.repeat(200_001);
    expect(applyRegexPresets(big, 'receive', list)).toBe(big);
  });

  it('send 不受大输入护栏限制', () => {
    const list = [preset({ find: 'a', replace: 'b', scope: 'send' })];
    const big = 'a'.repeat(200_001);
    expect(applyRegexPresets(big, 'send', list)).toBe('b'.repeat(200_001));
  });
});

describe('applyRegexPresets · 超时护栏', () => {
  it('累计耗时超 MAX_MS 时中止后续预设并 warn', () => {
    // 用递增时钟：每次 now() 前进 60ms。start=now()（t=60），首条替换后 now()=120，
    // 120-60>50 → 触发超时，后续预设不应用 → 停在首条结果 'A'。
    let t = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (t += 60));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const list = [
        preset({ id: '1', find: 'a', replace: 'A', scope: 'send' }),
        preset({ id: '2', find: 'A', replace: 'Z', scope: 'send' }),
      ];
      const out = applyRegexPresets('a', 'send', list);
      expect(out).toBe('A');
      expect(warn).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('存储 load/save', () => {
  it('save/load 往返保真', () => {
    saveRegexPresets([preset({ id: 'p1' }), preset({ id: 'p2', name: '二', find: 'x', replace: 'y' })]);
    const back = loadRegexPresets();
    expect(back).toHaveLength(2);
    expect(back[1]).toMatchObject({ id: 'p2', name: '二', find: 'x', replace: 'y' });
  });

  it('坏 JSON / 非数组 → []', () => {
    localStorage.setItem(REGEX_PRESETS_KEY, '{oops');
    expect(loadRegexPresets()).toEqual([]);
    localStorage.setItem(REGEX_PRESETS_KEY, '{"not":"array"}');
    expect(loadRegexPresets()).toEqual([]);
  });

  it('坏记录逐条跳过（缺 id 丢弃）；scope 非法回落 receive；enabled 缺省 true', () => {
    localStorage.setItem(
      REGEX_PRESETS_KEY,
      JSON.stringify([
        { id: 'ok', find: 'a', replace: 'b', flags: 'g' },
        { name: '缺 id' },
        { id: 'bad-scope', find: 'x', scope: 'nope', enabled: false },
        null,
        42,
      ]),
    );
    const back = loadRegexPresets();
    expect(back.map((p) => p.id)).toEqual(['ok', 'bad-scope']);
    expect(back[0].scope).toBe('receive');
    expect(back[0].enabled).toBe(true);
    expect(back[1].scope).toBe('receive');
    expect(back[1].enabled).toBe(false);
  });

  it('save 刷新缓存；getRegexPresets 命中缓存不再读盘', () => {
    saveRegexPresets([preset({ id: 'cached' })]);
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    expect(getRegexPresets().map((p) => p.id)).toEqual(['cached']);
    expect(getItem).not.toHaveBeenCalled();
    getItem.mockRestore();
  });

  it('缓存复位后重新读盘', () => {
    saveRegexPresets([preset({ id: 'p1' })]);
    invalidateRegexPresetsCache();
    localStorage.setItem(REGEX_PRESETS_KEY, JSON.stringify([preset({ id: 'p2' })]));
    expect(getRegexPresets().map((p) => p.id)).toEqual(['p2']);
  });

  it('applyRegexPresets 省略 presets 时读缓存', () => {
    saveRegexPresets([preset({ find: 'a', replace: 'Z', scope: 'send' })]);
    expect(applyRegexPresets('a', 'send')).toBe('Z');
  });
});

describe('CRUD 纯函数', () => {
  it('upsertPreset 新增到末尾', () => {
    const out = upsertPreset([preset({ id: 'p1' })], preset({ id: 'p2' }));
    expect(out.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('upsertPreset 已存在则原位替换（保持顺序）', () => {
    const base = [preset({ id: 'p1' }), preset({ id: 'p2' }), preset({ id: 'p3' })];
    const out = upsertPreset(base, preset({ id: 'p2', name: '改' }));
    expect(out.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(out[1].name).toBe('改');
  });

  it('removePreset 删除指定 id', () => {
    const base = [preset({ id: 'p1' }), preset({ id: 'p2' })];
    expect(removePreset(base, 'p1').map((p) => p.id)).toEqual(['p2']);
  });

  it('setPresetEnabled 切换启用状态', () => {
    const base = [preset({ id: 'p1', enabled: true })];
    expect(setPresetEnabled(base, 'p1', false)[0].enabled).toBe(false);
  });

  it('CRUD 不改入参（返回新数组）', () => {
    const base = [preset({ id: 'p1' })];
    const snapshot = JSON.stringify(base);
    upsertPreset(base, preset({ id: 'p2' }));
    removePreset(base, 'p1');
    setPresetEnabled(base, 'p1', false);
    expect(JSON.stringify(base)).toBe(snapshot);
  });

  it('createPreset 缺省 flags=g / scope=receive / enabled=true', () => {
    const p = createPreset();
    expect(p.flags).toBe('g');
    expect(p.scope).toBe('receive');
    expect(p.enabled).toBe(true);
    expect(p.id).toBeTruthy();
  });
});

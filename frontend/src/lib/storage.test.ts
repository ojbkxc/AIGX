/**
 * AIGX · lib/storage 单测：get/set/remove、JSON 存坏回落、旧键兼容
 * （readWithLegacy 读时回落 / migrateLegacyKey 一次性搬迁）、sessionStorage 同款面。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getJSON,
  getString,
  migrateLegacyKey,
  readWithLegacy,
  remove,
  setJSON,
  setString,
} from './storage';
import { STORAGE_KEYS, tableColcfgKey, tablePageSizeKey } from './storage-keys';

const { AUTH, BIZ, TABLE_COLUMNS, SESSION } = STORAGE_KEYS;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('getString / setString / remove', () => {
  it('写入后可读回', () => {
    setString(AUTH.EMAIL, 'admin@aigx.local');
    expect(getString(AUTH.EMAIL)).toBe('admin@aigx.local');
  });

  it('未写入时返回 null', () => {
    expect(getString(AUTH.TOKEN)).toBeNull();
  });

  it('remove 后读回 null', () => {
    setString(AUTH.ROLE, 'admin');
    remove(AUTH.ROLE);
    expect(getString(AUTH.ROLE)).toBeNull();
  });

  it('sessionStorage 同款读写，不落在 localStorage', () => {
    setString(SESSION.PURGE_AI_HANDOFF_V1, 'handoff-payload', 'session');
    expect(getString(SESSION.PURGE_AI_HANDOFF_V1, 'session')).toBe('handoff-payload');
    expect(localStorage.getItem(SESSION.PURGE_AI_HANDOFF_V1)).toBeNull();
  });
});

describe('getJSON / setJSON', () => {
  it('写入对象后可原样读回，存盘为 JSON 串', () => {
    const cfg = { v: 2, items: [{ key: 'name', visible: true }] };
    setJSON(BIZ.CHAT_ASSISTANT_CFG, cfg);
    expect(getJSON(BIZ.CHAT_ASSISTANT_CFG, null)).toEqual(cfg);
    expect(JSON.parse(localStorage.getItem(BIZ.CHAT_ASSISTANT_CFG) ?? 'null')).toEqual(cfg);
  });

  it('键缺失回落 fallback', () => {
    expect(getJSON(BIZ.CHAT_TITLE_CFG, { titleModel: 'gpt-4o-mini' })).toEqual({
      titleModel: 'gpt-4o-mini',
    });
  });

  it('存坏（非 JSON 串）回落 fallback', () => {
    localStorage.setItem(BIZ.CHAT_TITLE_CFG, '{not json');
    expect(getJSON(BIZ.CHAT_TITLE_CFG, { titleModel: 'gpt-4o-mini' })).toEqual({
      titleModel: 'gpt-4o-mini',
    });
  });

  it('sessionStorage 面同样支持 JSON 读写', () => {
    setJSON(BIZ.CHAT_EFFORT, { level: 'high' }, 'session');
    expect(getJSON(BIZ.CHAT_EFFORT, null, 'session')).toEqual({ level: 'high' });
    expect(localStorage.getItem(BIZ.CHAT_EFFORT)).toBeNull();
  });
});

describe('通配族 builder 产出注册前缀键', () => {
  it('tableColcfgKey / tablePageSizeKey 按前缀拼页面域', () => {
    expect(tableColcfgKey('models')).toBe('aigx-tbl-cols.models');
    expect(tablePageSizeKey('channels')).toBe('aigx-tbl-pagesize.channels');
  });

  it('builder 键可直接读写', () => {
    setString(tablePageSizeKey('models'), '50');
    expect(getString(tablePageSizeKey('models'))).toBe('50');
  });
});

describe('readWithLegacy 读时兼容', () => {
  const current = tablePageSizeKey('models');
  const legacy = TABLE_COLUMNS.LEGACY.MM_PAGE_SIZE;

  it('新键有值时优先新键', () => {
    localStorage.setItem(legacy, '200');
    setString(current, '50');
    expect(readWithLegacy(current, legacy)).toBe('50');
  });

  it('新键缺失回落旧键（只读不写）', () => {
    localStorage.setItem(legacy, '200');
    expect(readWithLegacy(current, legacy)).toBe('200');
    expect(localStorage.getItem(current)).toBeNull();
  });

  it('两键都缺返回 null', () => {
    expect(readWithLegacy(current, legacy)).toBeNull();
  });
});

describe('migrateLegacyKey 一次性搬迁', () => {
  const current = tableColcfgKey('models');
  const legacy = TABLE_COLUMNS.LEGACY.MM_COLCFG;

  it('旧键有值 → 搬进新键、删旧键、返回 true', () => {
    localStorage.setItem(legacy, '[{"key":"id"}]');
    expect(migrateLegacyKey(legacy, current)).toBe(true);
    expect(localStorage.getItem(current)).toBe('[{"key":"id"}]');
    expect(localStorage.getItem(legacy)).toBeNull();
  });

  it('旧键无值 → 返回 false，新键不被写入', () => {
    expect(migrateLegacyKey(legacy, current)).toBe(false);
    expect(localStorage.getItem(current)).toBeNull();
  });

  it('新键已有值 → 不覆盖新键，只清旧键', () => {
    localStorage.setItem(legacy, '[{"key":"id"}]');
    localStorage.setItem(current, '[{"key":"name"}]');
    expect(migrateLegacyKey(legacy, current)).toBe(true);
    expect(localStorage.getItem(current)).toBe('[{"key":"name"}]');
    expect(localStorage.getItem(legacy)).toBeNull();
  });

  it('sessionStorage 面只搬 session，不碰 local', () => {
    sessionStorage.setItem(legacy, 'x');
    expect(migrateLegacyKey(legacy, current, 'session')).toBe(true);
    expect(sessionStorage.getItem(current)).toBe('x');
    expect(sessionStorage.getItem(legacy)).toBeNull();
    expect(localStorage.getItem(current)).toBeNull();
  });
});

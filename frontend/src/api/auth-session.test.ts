/**
 * AIGX · api/auth-session 单测：getToken / authHeaders 的令牌读写、clearSession
 * 整组清键、handleUnauthorized 的 401 清会话 + 跳登录页行为，与原 client.ts
 * 401 分支逐条对齐。
 *
 * jsdom 不实现页面跳转（location.href 赋值不生效、不抛错，只发
 * "Not implemented: navigation" 的 console.error），故「跳登录页」的断言
 * 以该信号为准；「不跳」的用例反过来断言没有该信号。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, clearSession, getToken, handleUnauthorized } from './auth-session';
import { STORAGE_KEYS } from '../lib/storage-keys';

const { AUTH } = STORAGE_KEYS;

/** 登录态键清单（与 clearSession / handleUnauthorized 的清除范围一致） */
const SESSION_KEYS = [
  AUTH.TOKEN,
  AUTH.EMAIL,
  AUTH.USERNAME,
  AUTH.ROLE,
  AUTH.EXPIRES_AT,
  AUTH.MUST_CHANGE_PASSWORD,
] as const;

/** 写入一套完整登录态 */
function seedSession(): void {
  const values: Record<string, string> = {
    [AUTH.TOKEN]: 'test-token-123',
    [AUTH.EMAIL]: 'admin@aigx.local',
    [AUTH.USERNAME]: 'admin',
    [AUTH.ROLE]: 'admin',
    [AUTH.EXPIRES_AT]: '9999999999999',
    [AUTH.MUST_CHANGE_PASSWORD]: '1',
  };
  SESSION_KEYS.forEach((key) => localStorage.setItem(key, values[key]));
}

/** 断言整组登录态键都已清空 */
function expectSessionCleared(): void {
  SESSION_KEYS.forEach((key) => expect(localStorage.getItem(key)).toBeNull());
}

beforeEach(() => {
  localStorage.clear();
  // 默认定位在非登录页，各用例按需 pushState 到登录页路径
  window.history.pushState({}, '', '/dashboard');
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('getToken', () => {
  it('无令牌时返回 null', () => {
    expect(getToken()).toBeNull();
  });

  it('有令牌时原样读回', () => {
    localStorage.setItem(AUTH.TOKEN, 'abc.def.ghi');
    expect(getToken()).toBe('abc.def.ghi');
  });
});

describe('authHeaders', () => {
  it('无令牌时返回空对象（不带 Authorization 头）', () => {
    expect(authHeaders()).toEqual({});
  });

  it('有令牌时返回 Bearer 鉴权头', () => {
    localStorage.setItem(AUTH.TOKEN, 'abc');
    expect(authHeaders()).toEqual({ Authorization: 'Bearer abc' });
  });
});

describe('clearSession', () => {
  it('清除整组登录态键', () => {
    seedSession();
    clearSession();
    expectSessionCleared();
  });

  it('无会话时调用不抛（幂等）', () => {
    expect(() => clearSession()).not.toThrow();
  });
});

describe('handleUnauthorized', () => {
  it('有令牌且不在登录页：清会话、跳登录页、抛 Unauthorized', () => {
    seedSession();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => handleUnauthorized()).toThrow(new Error('Unauthorized'));
    expectSessionCleared();
    // jsdom 不实现跳转：href 赋值会发 "Not implemented: navigation" 信号
    expect(errSpy.mock.calls.some((call) => String(call[0]).includes('Not implemented: navigation'))).toBe(true);
  });

  it('有令牌但在登录页：不清会话、不跳、仍抛 Unauthorized', () => {
    seedSession();
    window.history.pushState({}, '', '/login');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => handleUnauthorized()).toThrow(new Error('Unauthorized'));
    expect(localStorage.getItem(AUTH.TOKEN)).toBe('test-token-123');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('有令牌但在登录页子路径：同样不清不跳', () => {
    seedSession();
    window.history.pushState({}, '', '/login/callback');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => handleUnauthorized()).toThrow(new Error('Unauthorized'));
    expect(localStorage.getItem(AUTH.TOKEN)).toBe('test-token-123');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('无令牌且不在登录页：不跳转、无副作用，仍抛 Unauthorized', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => handleUnauthorized()).toThrow(new Error('Unauthorized'));
    expect(errSpy).not.toHaveBeenCalled();
  });
});

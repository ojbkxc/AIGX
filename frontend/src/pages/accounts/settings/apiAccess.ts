import * as api from '../api';

/**
 * 安全读取 api 导出：其它测试常用 `vi.mock('./api', () => ({ ... }))` 局部 mock，
 * Vitest 的代理在访问未声明导出时会直接抛错（连 `typeof` 也会触发）。
 * 用 try/catch 包住访问，缺失时返回 undefined 由界面如实降级。
 */
export function apiExport<K extends keyof typeof api>(name: K): typeof api[K] | undefined {
  try {
    const value = (api as Record<string, unknown>)[name];
    return value === undefined ? undefined : (value as typeof api[K]);
  } catch {
    return undefined;
  }
}

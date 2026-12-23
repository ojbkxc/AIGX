// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 回归：按角色拆包后，客户首页必须拿到 pages/Dashboard.css 的基样式。
 *
 * 线上事故形态（2026-12-21 生产截图）：`AdminDashboard` 独家 import 了
 * `pages/Dashboard.css`，客户面板只带 52 行覆盖样式，于是卡片框、两列网格、
 * 用量摘要全部丢失 —— 文字挤成一列、底部导航压住正文。
 *
 * 判据分两层：
 *   1. 源码：客户面板自己 import 基样式表；
 *   2. 产物：构建后的 `CustomerDashboard-*.js` 里，**它自己那份** deps 表
 *      必须列出 `Dashboard-*.css` —— Vite 在 css 变更时会给客户端模块打
 *      `/* empty css *\/`，说明样式挂在该模块上；没有这条就说明样式表已经
 *      换主（回到只被管理端引用的状态）。
 */
const ROOT = resolve(__dirname, '../..');
const ASSETS = resolve(ROOT, '../static/assets');

function read(path: string): string {
  return readFileSync(resolve(ROOT, path), 'utf8');
}

function customerDepsFromRouterChunk(): string[] {
  const routerName = readdirSync(ASSETS).find((n) => {
    if (!n.startsWith('Dashboard-') || !n.endsWith('.js')) return false;
    const text = readFileSync(resolve(ASSETS, n), 'utf8');
    return text.includes('import("./CustomerDashboard-') && text.includes('__vite__mapDeps');
  });
  expect(routerName).toBeTruthy();
  const code = readFileSync(resolve(ASSETS, routerName!), 'utf8');
  const tableMatch = code.match(/m\.f=\[(\[?[^\]]+)\]/);
  expect(tableMatch).toBeTruthy();
  const files = JSON.parse(`[${tableMatch![1]}]`) as string[];
  const depMatch = code.match(/import\("\.\/CustomerDashboard-[^"]+\.js"\),__vite__mapDeps\(\[([^\]]+)\]\)/);
  expect(depMatch).toBeTruthy();
  return depMatch![1].split(',').map((idx) => files[Number(idx)]);
}

describe('customer dashboard keeps its base stylesheet', () => {
  it('imports pages/Dashboard.css from the customer panel', () => {
    const source = read('src/components/dashboard/CustomerDashboard.tsx');
    expect(source.includes("import '../../pages/Dashboard.css';")).toBe(true);
  });

  it('the base stylesheet still defines the layout the panel relies on', () => {
    const css = read('src/pages/Dashboard.css');
    expect(css.includes('.customer-home-start')).toBe(true);
    expect(css.includes('.customer-home-card')).toBe(true);
  });

  it('includes both base Dashboard CSS and CustomerDashboard CSS in the customer chunk deps', () => {
    const deps = customerDepsFromRouterChunk();
    expect(deps.some((d) => /^assets\/Dashboard-.*\.css$/.test(d))).toBe(true);
    expect(deps.some((d) => /^assets\/CustomerDashboard-.*\.css$/.test(d))).toBe(true);
  });
});

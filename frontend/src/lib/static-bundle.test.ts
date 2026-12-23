// @vitest-environment node
/**
 * 首屏体积预算回归门禁：读已入库的 static/index.html，检查「入口脚本 +
 * modulepreload」这一组首屏必载资源的大小，并确认按角色拆分的 chunk
 * 不再被预加载。
 *
 * 为什么读产物而不是读源码：源码里的 lazy() 写法可以有无数种，只有构建产物
 * 才能说明浏览器首屏真的会下载什么。CI 的「static 与源码一致」闸门保证这里
 * 读到的产物与当前源码同版。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const STATIC_DIR = resolve(__dirname, '../../../static');

function firstScreenAssets(): string[] {
  const html = readFileSync(resolve(STATIC_DIR, 'index.html'), 'utf8');
  const assets: string[] = [];
  const script = /<script[^>]*type="module"[^>]*src="\/assets\/([^"]+)"/g;
  const preload = /<link[^>]*rel="modulepreload"[^>]*href="\/assets\/([^"]+)"/g;
  for (const re of [script, preload]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) assets.push(m[1]);
  }
  return assets;
}

function sizeOf(file: string): number {
  return statSync(resolve(STATIC_DIR, 'assets', file)).size;
}

describe('first-screen bundle budget', () => {
  const assets = firstScreenAssets();

  it('lists the entry script and its modulepreloads', () => {
    expect(assets.length).toBeGreaterThan(0);
    expect(assets.some((f) => f.startsWith('index-'))).toBe(true);
  });

  it('keeps the first-screen JS under budget (raw bytes)', () => {
    const total = assets.filter((f) => f.endsWith('.js')).reduce((sum, f) => sum + sizeOf(f), 0);
    // 预算按「入口 + 预加载」原始体积计；超过时先拆包或去重，再上调此数。
    expect(total).toBeLessThan(3_000_000);
  });

  it('never preloads the admin-only dashboard or the onboarding wizard', () => {
    expect(assets.some((f) => f.startsWith('AdminDashboard-'))).toBe(false);
    expect(assets.some((f) => f.startsWith('OnboardingWizard-'))).toBe(false);
    expect(assets.some((f) => f.startsWith('CustomerDashboard-'))).toBe(false);
  });
});

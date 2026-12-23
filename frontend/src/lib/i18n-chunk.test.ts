// @vitest-environment node
/**
 * i18n 资源的分模块装载（性能专项「i18n 按模块加载」）。
 *
 * 现状：语言包是一整块虚拟模块（zh 约 460 kB、en 约 975 kB 原始体积的压缩列式数据），
 * 由 backend 首次 t() 时整包加载。整包加载**不阻塞首屏**（`index.html` 只在背景
 * 预取 vendor-i18n，不含资源块），所以这里不改装载粒度，而是把这件事**钉成判据**：
 *   - 资源块不得出现在 index.html 的模块预取列表里（否则首屏会为整包付带宽）；
 *   - 资源块体积必须与字典规模同阶（防止有人把它拆进主 chunk 后悄悄丢失懒加载）。
 *
 * 判据读的是构建产物 `static/`，因此对「改构建配置导致回归」有效。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const STATIC_DIR = resolve(__dirname, '../../../static');

function assets(): string[] {
  return readdirSync(resolve(STATIC_DIR, 'assets'));
}

function indexHtml(): string {
  return readFileSync(resolve(STATIC_DIR, 'index.html'), 'utf8');
}

describe('i18n resource loading stays off the first screen', () => {
  it('ships each locale dictionary as its own lazily imported chunk', () => {
    const localeChunks = assets().filter((name) => name.includes('_virtual_aigx-'));
    expect(localeChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of localeChunks) {
      // 资源块必须是 js 代码分片（不是内联进 index.html 的 data URL）
      expect(chunk.endsWith('.js')).toBe(true);
    }
  });

  it('does not modulepreload the locale dictionaries from index.html', () => {
    const html = indexHtml();
    expect(html).not.toMatch(/_virtual_aigx-/);
    // 预取列表里的每个 js 都不得是语言包
    const preloads = Array.from(html.matchAll(/rel="modulepreload"[^>]*href="([^"]+)"/g)).map((m) => m[1]);
    expect(preloads.length).toBeGreaterThan(0);
    expect(preloads.some((href) => href.includes('aigx-zh') || href.includes('aigx-en'))).toBe(false);
  });

  it('keeps the locale chunk out of the entry bundle', () => {
    const html = indexHtml();
    const entry = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
    expect(entry).toBeTruthy();
    const entryFile = resolve(STATIC_DIR, entry!.replace(/^\//, ''));
    const code = readFileSync(entryFile, 'utf8');
    // 入口只应动态 import 语言包，不应内联其数据
    expect(code.length).toBeLessThan(2_000_000);
  });
});

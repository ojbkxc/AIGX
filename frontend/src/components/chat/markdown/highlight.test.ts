import { describe, expect, it } from 'vitest';
import { ensureLanguage, highlightCode, isLanguageReady, normalizeLang } from './highlight';

describe('prism highlight static loader map', () => {
  it('normalizes common aliases', () => {
    expect(normalizeLang('py')).toBe('python');
    expect(normalizeLang('rs')).toBe('rust');
    expect(normalizeLang('yml')).toBe('yaml');
    expect(normalizeLang('sh')).toBe('bash');
  });

  it('rejects unknown or prototype-pollution keys', async () => {
    expect(await ensureLanguage('not-a-real-language')).toBe(false);
    expect(await ensureLanguage('__proto__')).toBe(false);
    expect(await ensureLanguage('constructor')).toBe(false);
    expect(await ensureLanguage('toString')).toBe(false);
  });

  it('loads dynamic languages and highlights code', async () => {
    expect(await ensureLanguage('python')).toBe(true);
    expect(isLanguageReady('py')).toBe(true);
    expect(highlightCode('def foo():\n    return 1', 'python')).toContain('token');

    expect(await ensureLanguage('rust')).toBe(true);
    expect(isLanguageReady('rs')).toBe(true);
    expect(highlightCode('fn main() {}', 'rust')).toContain('token');

    expect(await ensureLanguage('tsx')).toBe(true);
    expect(isLanguageReady('tsx')).toBe(true);
  });
});

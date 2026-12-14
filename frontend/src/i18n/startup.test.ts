import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const loaders = { zh: vi.fn(), en: vi.fn() };
const chinese = { default: [[], [['日志', '简体日志']]] };
const english = { default: [[], ['日志'], ['Logs']] };
const geoFetch = vi.fn();
const geoResult = (lang: 'en' | 'zh') => ({ ok: true, json: async () => ({ data: { lang } }) });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetModules();
  // Re-register factories because Vitest otherwise caches a mocked import's
  // result even after resetModules, which would bypass delayed/error loaders.
  vi.doMock('i18next', async (importOriginal) => {
    const original = await importOriginal<typeof import('i18next')>();
    return { ...original, default: original.default.createInstance() };
  });
  vi.doMock('virtual:aigx-zh-resources', () => loaders.zh());
  vi.doMock('virtual:aigx-en-resources', () => loaders.en());
  localStorage.clear();
  vi.stubGlobal('fetch', geoFetch.mockReset());
  geoFetch.mockResolvedValue({ ok: false });
  loaders.zh.mockReset().mockResolvedValue(chinese);
  loaders.en.mockReset().mockResolvedValue(english);
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { lang: 'en', path: '/settings?tab=timeout', idle: 'zh', text: 'Logs', html: 'en' },
  { lang: 'zh', path: '/wallet?tab=bills', idle: 'en', text: '简体日志', html: 'zh-CN' },
] as const)('loads only the selected language on a direct link to $path', async ({ lang, path, idle, text, html }) => {
  window.history.replaceState({}, '', path);
  localStorage.setItem('i18n_lang', lang);
  const locale = await import('./index');
  await locale.i18nReady;
  expect(locale.default.t('日志')).toBe(text);
  expect(document.documentElement.lang).toBe(html);
  expect(geoFetch).not.toHaveBeenCalled();
  expect(loaders[lang]).toHaveBeenCalledTimes(1);
  expect(loaders[idle]).not.toHaveBeenCalled();
});

it('uses a quick GeoIP recommendation on first render without persisting it', async () => {
  const zh = deferred<typeof chinese>();
  loaders.zh.mockReturnValue(zh.promise);
  geoFetch.mockResolvedValue(geoResult('en'));
  const locale = await import('./index');
  await vi.waitFor(() => expect(geoFetch).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(loaders.zh).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(loaders.en).toHaveBeenCalledTimes(1));
  zh.resolve(chinese);
  await locale.i18nReady;
  expect(locale.default.t('日志')).toBe('Logs');
  expect(localStorage.getItem('i18n_lang')).toBeNull();
});

it('does not block first render on a slow recommended dictionary', async () => {
  const en = deferred<typeof english>();
  loaders.en.mockReturnValue(en.promise);
  geoFetch.mockResolvedValue(geoResult('en'));
  const locale = await import('./index');
  await locale.i18nReady;
  expect(locale.default.t('日志')).toBe('简体日志');
  await vi.waitFor(() => expect(loaders.en).toHaveBeenCalledTimes(1));
  en.resolve(english);
  await vi.waitFor(() => expect(locale.default.t('日志')).toBe('Logs'));
});

it('does not let a late GeoIP response overwrite a manual choice', async () => {
  const geo = deferred<ReturnType<typeof geoResult>>();
  geoFetch.mockReturnValue(geo.promise);
  const locale = await import('./index');
  await locale.i18nReady;
  expect(locale.default.t('日志')).toBe('简体日志');
  locale.setLanguage('zh');
  geo.resolve(geoResult('en'));
  await vi.waitFor(() => expect(localStorage.getItem('i18n_lang')).toBe('zh'));
  expect(locale.default.language).toBe('zh');
  expect(loaders.en).not.toHaveBeenCalled();
});

it('keeps previous text until the new dictionary is ready; the last click wins', async () => {
  const en = deferred<typeof english>();
  loaders.en.mockReturnValue(en.promise);
  localStorage.setItem('i18n_lang', 'zh');
  const locale = await import('./index');
  await locale.i18nReady;
  locale.setLanguage('en');
  await vi.waitFor(() => expect(loaders.en).toHaveBeenCalledTimes(1));
  expect(locale.default.t('日志')).toBe('简体日志');
  locale.setLanguage('zh');
  en.resolve(english);
  await vi.waitFor(() => expect(locale.default.hasResourceBundle('zh', 'translation')).toBe(true));
  expect(locale.default.t('日志')).toBe('简体日志');
  locale.setLanguage('en');
  await vi.waitFor(() => expect(locale.default.t('日志')).toBe('Logs'));
  expect(loaders.en).toHaveBeenCalledTimes(1);
});

it('keeps translations and the persisted choice when a manual chunk fails', async () => {
  loaders.en.mockRejectedValue(new Error('missing chunk'));
  localStorage.setItem('i18n_lang', 'zh');
  const locale = await import('./index');
  await locale.i18nReady;
  locale.setLanguage('en');
  await vi.waitFor(() => expect(loaders.en).toHaveBeenCalledTimes(1));
  expect(locale.default.t('日志')).toBe('简体日志');
  expect(localStorage.getItem('i18n_lang')).toBe('zh');
});

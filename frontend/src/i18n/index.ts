import i18n, { type BackendModule, type InitOptions } from 'i18next';
import { initReactI18next } from 'react-i18next';
import { unpackLanguageColumns, unpackLanguageResources, type LanguageResources } from './packed';

export type AppLanguage = 'zh' | 'en';

// zh-Hant.json remains an editable reference, but is not an enabled language.
export const SUPPORTED_LANGS: Array<{ code: AppLanguage; label: string }> = [
  { code: 'zh', label: '简体中文' },
  { code: 'en', label: 'English' },
];

/** Login and signed-in menus use the same current label and one-click cycle. */
export function getLanguageCycle(language: string | undefined) {
  const index = Math.max(0, SUPPORTED_LANGS.findIndex(({ code }) => code === language));
  return {
    current: SUPPORTED_LANGS[index],
    next: SUPPORTED_LANGS[(index + 1) % SUPPORTED_LANGS.length],
  };
}

const STORAGE_KEY = 'i18n_lang';
const GEO_REQUEST_LIMIT_MS = 1500;
const bundleImports: Record<AppLanguage, () => Promise<LanguageResources>> = {
  zh: async () => unpackLanguageResources((await import('virtual:aigx-zh-resources')).default),
  en: async () => unpackLanguageColumns((await import('virtual:aigx-en-resources')).default),
};
const bundles = new Map<AppLanguage, Promise<LanguageResources>>();

function supported(raw: unknown): AppLanguage | undefined {
  return raw === 'zh' || raw === 'en' ? raw : undefined;
}

function savedLanguage(): AppLanguage | undefined {
  try {
    return supported(localStorage.getItem(STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function browserLanguage(): AppLanguage {
  return (navigator.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/** Concurrent consumers share the same request. A later explicit retry can
 * retry a failed chunk rather than reusing a rejected promise. */
function loadBundle(lang: AppLanguage): Promise<LanguageResources> {
  const existing = bundles.get(lang);
  if (existing) return existing;
  const pending = bundleImports[lang]().catch((error: unknown) => {
    bundles.delete(lang);
    throw error;
  });
  bundles.set(lang, pending);
  return pending;
}

const backend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, _namespace, callback) {
    const lang = supported(language);
    if (!lang) { callback(null, {}); return; }
    void loadBundle(lang).then((bundle) => callback(null, bundle), (error: unknown) => {
      callback(error instanceof Error ? error : new Error(String(error)), false);
    });
  },
};

function geoLanguage(): Promise<AppLanguage | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEO_REQUEST_LIMIT_MS);
  return fetch('/api/public/geo-lang', { signal: controller.signal })
    .then((response) => response.ok ? response.json() : undefined)
    .then((body) => supported(body?.data?.lang ?? body?.lang))
    .catch(() => undefined)
    .finally(() => clearTimeout(timeout));
}

const initOptions: InitOptions = {
  // Locales are complete, parity-checked dictionaries. Missing keys already
  // render as their Chinese source phrase without fetching a second locale.
  fallbackLng: false,
  supportedLngs: SUPPORTED_LANGS.map(({ code }) => code),
  load: 'languageOnly',
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  returnNull: false,
  returnEmptyString: true,
};

let selection = 0;

/** Load first, then switch. A late GeoIP response or earlier click must not
 * override a later manual choice. Keep the current dictionary on failure. */
async function applyLanguage(lang: AppLanguage, turn: number, persist: boolean): Promise<void> {
  if (turn !== selection) return;
  try {
    const bundle = await loadBundle(lang);
    if (turn !== selection) return;
    if (!i18n.hasResourceBundle(lang, 'translation')) {
      i18n.addResourceBundle(lang, 'translation', bundle, true, true);
    }
    await i18n.changeLanguage(lang);
    if (turn === selection) document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    if (persist && turn === selection) {
      try { localStorage.setItem(STORAGE_KEY, lang); } catch { /* usable for this session */ }
    }
  } catch {
    // Do not switch to an unloaded language or persist a failed selection.
  }
}

export const i18nReady: Promise<void> = (async () => {
  const saved = savedLanguage();
  const preferred = saved ?? browserLanguage();
  const autoTurn = selection;
  // Start both lookups now. An alternate GeoIP dictionary may win first
  // paint only if it is already loaded; never wait for a second download
  // when the preferred dictionary can render the interface.
  type Candidate = { lang: AppLanguage; bundle: LanguageResources };
  let readyRecommendation: Candidate | undefined;
  const recommendation = saved ? undefined : geoLanguage().then(async (lang) => {
    if (!lang || lang === preferred || autoTurn !== selection) return undefined;
    try {
      readyRecommendation = { lang, bundle: await loadBundle(lang) };
      return readyRecommendation;
    } catch {
      return undefined;
    }
  });
  const first = await loadBundle(preferred).then(
    (bundle) => ({ candidate: { lang: preferred, bundle }, error: undefined }),
    (error: unknown) => ({ candidate: undefined, error }),
  );
  const picked = readyRecommendation ?? first.candidate ?? await recommendation;
  if (!picked) throw first.error;
  const { lang: initial, bundle } = picked;
  await i18n.use(backend).use(initReactI18next).init({
    ...initOptions,
    lng: initial,
    resources: { [initial]: { translation: bundle } },
    partialBundledLanguages: true,
  });
  document.documentElement.lang = initial === 'zh' ? 'zh-CN' : 'en';
  void recommendation?.then((candidate) => {
    if (candidate && candidate.lang !== initial && !savedLanguage()) {
      void applyLanguage(candidate.lang, autoTurn, false);
    }
  });
})();

export default i18n;

/** Keep the existing synchronous return contract for callers. */
export function setLanguage(lang: AppLanguage): AppLanguage {
  const turn = ++selection;
  void i18nReady.then(() => applyLanguage(lang, turn, true)).catch(() => undefined);
  return lang;
}

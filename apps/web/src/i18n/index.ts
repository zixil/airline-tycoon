import i18next, { type i18n as I18nInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';
import enCommon from './locales/en/common.json' with { type: 'json' };
import enErrors from './locales/en/errors.json' with { type: 'json' };
import enGlossary from './locales/en/glossary.json' with { type: 'json' };
import zhCnCommon from './locales/zh-CN/common.json' with { type: 'json' };
import zhCnErrors from './locales/zh-CN/errors.json' with { type: 'json' };
import zhCnGlossary from './locales/zh-CN/glossary.json' with { type: 'json' };

export const SUPPORTED_LOCALES = ['en', 'zh-CN'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = 'en';
export const I18N_NAMESPACES = ['common', 'errors', 'glossary'] as const;
export type I18nNamespace = (typeof I18N_NAMESPACES)[number];
export const LOCALE_STORAGE_KEY = 'airline-tycoon.locale';

export const resources = {
  en: {
    common: enCommon,
    errors: enErrors,
    glossary: enGlossary,
  },
  'zh-CN': {
    common: zhCnCommon,
    errors: zhCnErrors,
    glossary: zhCnGlossary,
  },
} as const;

export function normalizeLocaleTag(tag: string | null | undefined): SupportedLocale | null {
  if (!tag) {
    return null;
  }
  const normalized = tag.trim().toLowerCase();
  if (normalized === 'zh-cn' || normalized === 'zh-hans' || normalized === 'zh-hans-cn' || normalized === 'zh') {
    return 'zh-CN';
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return 'en';
  }
  return null;
}

export function detectInitialLocale(
  persistedPreference?: string | null,
  browserLanguages?: readonly string[],
): SupportedLocale {
  const fromStorage = normalizeLocaleTag(persistedPreference);
  if (fromStorage) {
    return fromStorage;
  }
  if (browserLanguages) {
    for (const lang of browserLanguages) {
      const matched = normalizeLocaleTag(lang);
      if (matched) {
        return matched;
      }
    }
  }
  return DEFAULT_LOCALE;
}

export function setDocumentLanguage(locale: SupportedLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export async function createWebI18n(
  initialLocale: SupportedLocale = DEFAULT_LOCALE,
  options?: { readonly bindReact?: boolean },
): Promise<I18nInstance> {
  const instance = i18next.createInstance();
  if (options?.bindReact ?? false) {
    instance.use(initReactI18next);
  }
  await instance.init({
    resources,
    lng: initialLocale,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: [...SUPPORTED_LOCALES],
    ns: [...I18N_NAMESPACES],
    defaultNS: 'common',
    interpolation: {
      escapeValue: false,
    },
    returnNull: false,
  });
  return instance;
}

export async function initBrowserI18n(): Promise<I18nInstance> {
  const stored = typeof window !== 'undefined' ? window.localStorage.getItem(LOCALE_STORAGE_KEY) : null;
  const languages = typeof navigator !== 'undefined' ? navigator.languages : undefined;
  const initialLocale = detectInitialLocale(stored, languages);
  const instance = await createWebI18n(initialLocale, { bindReact: true });
  setDocumentLanguage(initialLocale);
  instance.on('languageChanged', (lng: string) => {
    const normalized = normalizeLocaleTag(lng) ?? DEFAULT_LOCALE;
    setDocumentLanguage(normalized);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    }
  });
  return instance;
}

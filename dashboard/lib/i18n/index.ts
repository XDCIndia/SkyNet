/**
 * Minimal typed i18n (#1137): dictionaries in ./messages, no runtime library.
 * Pure and server/client safe; the React context lives in components/I18nProvider.
 */
import { en, type MessageKey, type Messages } from './messages/en';
import { hi } from './messages/hi';

export type { MessageKey, Messages };

export const LOCALES = {
  en: { label: 'English', intl: 'en-US' },
  hi: { label: 'हिन्दी', intl: 'hi-IN' },
} as const;

export type Locale = keyof typeof LOCALES;
export const DEFAULT_LOCALE: Locale = 'en';
export const LOCALE_COOKIE = 'skynet-locale';

const CATALOGS: Record<Locale, Partial<Messages>> = { en, hi };

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(LOCALES, v);
}

/** Cookie first, then the first supported Accept-Language tag, then English. */
export function resolveLocale(cookie?: string | null, acceptLanguage?: string | null): Locale {
  if (isLocale(cookie)) return cookie;
  for (const part of (acceptLanguage ?? '').split(',')) {
    const base = (part.split(';')[0] ?? '').trim().toLowerCase().split('-')[0] ?? '';
    if (isLocale(base)) return base;
  }
  return DEFAULT_LOCALE;
}

/** Translate `key`; a missing translation falls back to English, then to `fallback`/key. */
export function translate(
  locale: Locale,
  key: MessageKey | (string & {}),
  vars?: Record<string, string | number>,
  fallback?: string
): string {
  const catalog = CATALOGS[locale] as Record<string, string | undefined>;
  const base = en as Record<string, string>;
  const text = catalog[key] ?? base[key] ?? fallback ?? key;
  return vars ? text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text;
}

/** BCP-47 tag for Intl / toLocaleString. */
export function intlLocale(locale: Locale): string {
  return LOCALES[locale].intl;
}

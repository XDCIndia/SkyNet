'use client';

import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  intlLocale,
  translate,
  type Locale,
  type MessageKey,
} from '@/lib/i18n';

interface I18nValue {
  locale: Locale;
  /** BCP-47 tag for number/date formatting, e.g. pass to formatNumber(). */
  intl: string;
  t: (key: MessageKey | (string & {}), vars?: Record<string, string | number>, fallback?: string) => string;
  setLocale: (next: Locale) => void;
}

// Default (no provider, e.g. isolated component tests) = English.
const DEFAULT_VALUE: I18nValue = {
  locale: DEFAULT_LOCALE,
  intl: intlLocale(DEFAULT_LOCALE),
  t: (key, vars, fallback) => translate(DEFAULT_LOCALE, key, vars, fallback),
  setLocale: () => undefined,
};

const I18nContext = createContext<I18nValue>(DEFAULT_VALUE);

export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: React.ReactNode;
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  // Persist per viewer: one-year cookie, read server-side by app/layout.tsx.
  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
      document.documentElement.lang = next;
    } catch {
      /* cookies blocked: choice lasts for this page view only */
    }
  }, []);

  const value = useMemo<I18nValue>(
    () => ({
      locale,
      intl: intlLocale(locale),
      t: (key, vars, fallback) => translate(locale, key, vars, fallback),
      setLocale,
    }),
    [locale, setLocale]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}

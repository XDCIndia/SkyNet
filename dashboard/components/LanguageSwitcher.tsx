'use client';

import React from 'react';
import { Languages } from 'lucide-react';
import { LOCALES, isLocale } from '@/lib/i18n';
import { ICON_NAV } from '@/lib/design-tokens';
import { useI18n } from './I18nProvider';

/** Language switcher (#1137). Choice is saved in a cookie by the provider. */
export default function LanguageSwitcher() {
  const { locale, setLocale, t } = useI18n();
  return (
    <div className="w-full flex items-center gap-3 px-3 py-2 rounded-xl text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
      <Languages className={ICON_NAV} aria-hidden="true" />
      <select
        value={locale}
        onChange={(e) => isLocale(e.target.value) && setLocale(e.target.value)}
        aria-label={t('common.language')}
        className="flex-1 min-w-0 bg-transparent text-sm font-medium text-[var(--text-secondary)] outline-none"
      >
        {Object.entries(LOCALES).map(([code, meta]) => (
          <option key={code} value={code} className="bg-[var(--bg-card)]">
            {meta.label}
          </option>
        ))}
      </select>
    </div>
  );
}

'use client';

import { useI18n } from './I18nProvider';

/** Skip link — WCAG 2.4.1 Bypass Blocks (#118), localized (#1137). */
export default function SkipLink() {
  const { t } = useI18n();
  return (
    <a
      href="#main-content"
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-4 focus:py-2 focus:bg-[var(--accent-blue)] focus:text-[var(--text-primary)] focus:rounded-xl focus:outline-none focus:shadow-lg"
    >
      {t('common.skipToMain')}
    </a>
  );
}

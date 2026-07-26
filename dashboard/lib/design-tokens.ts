export const tokens = {
  background: {
    void: '#020408',
    deep: '#05080F',
    surface: '#080D18',
    raised: '#0C1220',
    lifted: '#101828',
  },
  blue: {
    50: '#E6F4FF',
    100: '#B3DEFF',
    200: '#80C8FF',
    300: '#4DB2FF',
    400: '#1E90FF',
    500: '#1873CC',
    600: '#125699',
  },
  // #638: 3-level text hierarchy (theme-driven via CSS vars)
  text: {
    primary: 'var(--text-primary)',
    secondary: 'var(--text-secondary)',
    tertiary: 'var(--text-tertiary)',
    muted: 'var(--text-muted)',
    dimmed: 'var(--text-muted)',
  },
  border: {
    subtle: 'rgba(30, 144, 255, 0.06)',
    card: 'rgba(30, 144, 255, 0.12)',
    glow: 'rgba(77, 178, 255, 0.30)',
    input: 'rgba(30, 144, 255, 0.10)',
    interactive: 'rgba(77, 178, 255, 0.40)',
  },
  shadow: {
    sm: '0 1px 2px rgba(0,0,0,0.50)',
    md: '0 4px 12px rgba(0,0,0,0.60), 0 0 24px -4px rgba(77,178,255,0.15)',
    lg: '0 8px 24px rgba(0,0,0,0.70), 0 0 32px -4px rgba(77,178,255,0.15)',
    inset: 'inset 0 1px 2px rgba(0,0,0,0.40)',
    blueGlow: 'rgba(77,178,255,0.15)',
  },
  // #635: SF Pro / system font stacks
  font: {
    sans: 'var(--font-sans)',
    mono: 'var(--font-mono)',
    heading: 'var(--font-sans)',
    section: 'var(--font-mono)',
  },
  fontSize: {
    xs: '12px',
    sm: '13px',
    base: '14px',
    lg: '14px',
    xl: '14px',
    '2xl': '24px',
    '3xl': '24px',
    '4xl': '24px',
  },
  fontWeight: {
    normal: '400',
    medium: '500',
  },
  letterSpacing: {
    body: '-0.15px',
  },
  // #630: 8px nav, 16px cards, pill CTAs
  borderRadius: {
    nav: '8px',
    card: '16px',
    pill: '9999px',
  },
  // #629: 14px nav, 20px cards, 24px empty state
  icon: {
    nav: 'w-3.5 h-3.5',
    card: 'w-5 h-5',
    empty: 'w-6 h-6',
  },
} as const;

export const ICON_NAV = tokens.icon.nav;
export const ICON_CARD = tokens.icon.card;
export const ICON_EMPTY = tokens.icon.empty;

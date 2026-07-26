import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // Precision Darkness Background Stack (Issue #76)
        void: "#020408",
        deep: "#05080F",
        surface: "#080D18",
        raised: "#0C1220",
        lifted: "#101828",
        
        // Brand Blue Palette (6 stops)
        blue: {
          50: "#E6F4FF",
          100: "#B3DEFF",
          200: "#80C8FF",
          300: "#4DB2FF",
          400: "#1E90FF",
          500: "#1873CC",
          600: "#125699",
        },
        
        // #638: 3-level text hierarchy (theme-driven via CSS vars)
        text: {
          primary: "var(--text-primary)",
          secondary: "var(--text-secondary)",
          tertiary: "var(--text-tertiary)",
          muted: "var(--text-muted)",
          dimmed: "var(--text-muted)",
        },
        
        // Legacy tokens (keep for compatibility during transition)
        background: "var(--background)",
        foreground: "var(--foreground)",
        card: {
          DEFAULT: "var(--card)",
          border: "var(--card-border)",
        },
        primary: {
          DEFAULT: "#1E90FF",
          dark: "#1873CC",
          light: "#4BA6FF",
        },
        success: "#00ff88",
        warning: "#ffaa00",
        error: "#ff4444",
        xdc: {
          bg: "#0a0a1a",
          card: "#151530",
          border: "#2a2a50",
          blue: "#1E90FF",
        },
      },
      fontFamily: {
        // #635: SF Pro / system stack
        sans: ["var(--font-sans)"],
        mono: ["var(--font-mono)"],
        heading: ["var(--font-sans)"],
      },
      fontSize: {
        // #635: 12/13/14/24 scale
        xs: "12px",
        sm: "13px",
        base: "14px",
        lg: "14px",
        xl: "14px",
        "2xl": "24px",
        "3xl": "24px",
        "4xl": "24px",
      },
      fontWeight: {
        // #635: 400/500 only
        normal: "400",
        medium: "500",
      },
      borderRadius: {
        // #630: 8px nav, 16px cards, pill CTAs
        nav: "8px",
        card: "16px",
        pill: "9999px",
        xl: "16px",
        "2xl": "16px",
      },
      animation: {
        "spin-slow": "spin 3s linear infinite",
        pulse: "pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite",
      },
      backdropBlur: {
        xs: "2px",
      },
    },
  },
  plugins: [],
};

export default config;

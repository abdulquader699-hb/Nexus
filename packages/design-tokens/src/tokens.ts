export type ThemeMode = "dark" | "light";

export interface ThemePalette {
  background: string;
  surface1: string;
  surface2: string;
  border: string;
  text: string;
  mutedText: string;
  intelligence: string;
  development: string;
  automation: string;
  success: string;
  warning: string;
  error: string;
}

export const NEXUS_PALETTES: Record<ThemeMode, ThemePalette> = {
  dark: {
    background: "#07090D",
    surface1: "#0F131A",
    surface2: "#151B25",
    border: "#252D3A",
    text: "#F4F6FA",
    mutedText: "#929BAA",
    intelligence: "#8B9CF7",
    development: "#4FD8E8",
    automation: "#B18CFF",
    success: "#42C99A",
    warning: "#E7B65C",
    error: "#F07178",
  },
  light: {
    background: "#F7F8FB",
    surface1: "#FFFFFF",
    surface2: "#EEF1F6",
    border: "#DCE1EA",
    text: "#11151C",
    mutedText: "#566070",
    intelligence: "#4355C7",
    development: "#08798A",
    automation: "#6D3FD1",
    success: "#12805C",
    warning: "#8F6100",
    error: "#C2343D",
  },
} as const;

export const NEXUS_TYPOGRAPHY = {
  headingFont: "var(--font-space-grotesk), 'Space Grotesk', system-ui, sans-serif",
  sansFont: "var(--font-geist-sans), 'Geist', 'Inter', system-ui, sans-serif",
  monoFont: "var(--font-geist-mono), 'Geist Mono', ui-monospace, monospace",
  scalePx: [12, 14, 16, 20, 24, 32, 48, 72] as const,
} as const;

export const NEXUS_SPACING = {
  basePx: 4,
  radiiPx: {
    sm: 6,
    md: 10,
    lg: 16,
  },
} as const;

export const NEXUS_MOTION = {
  pressMs: 120,
  hoverMs: 200,
  panelMs: 320,
  sceneMs: 600,
  easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
  spring: {
    stiffness: 380,
    damping: 32,
    mass: 0.9,
  },
} as const;

export const ACCENT_PRESETS = [
  { id: "intelligence", label: "Intelligence Indigo", dark: "#8B9CF7", light: "#4355C7" },
  { id: "development", label: "Development Cyan", dark: "#4FD8E8", light: "#08798A" },
  { id: "automation", label: "Automation Violet", dark: "#B18CFF", light: "#6D3FD1" },
  { id: "emerald", label: "Verified Emerald", dark: "#42C99A", light: "#12805C" },
] as const;

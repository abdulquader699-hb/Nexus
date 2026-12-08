import { NEXUS_PALETTES, type ThemeMode } from "./tokens.js";

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/;

export function parseHexColor(hex: string): [number, number, number] {
  const match = HEX_COLOR_RE.exec(hex.trim());
  if (!match?.[1]) {
    throw new Error(`Invalid 6-digit hex color: ${hex}`);
  }
  const value = match[1];
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function linearizeChannel(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export function getRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex);
  return (
    0.2126 * linearizeChannel(r) +
    0.7152 * linearizeChannel(g) +
    0.0722 * linearizeChannel(b)
  );
}

export function getContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = getRelativeLuminance(foregroundHex);
  const l2 = getRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function meetsWcagAA(
  foregroundHex: string,
  backgroundHex: string,
  kind: "normal-text" | "large-text" | "ui-component" = "normal-text"
): boolean {
  const threshold = kind === "normal-text" ? 4.5 : 3.0;
  return getContrastRatio(foregroundHex, backgroundHex) >= threshold;
}

/**
 * Picks `#11151C` or `#F4F6FA` as text on a custom accent button and verifies WCAG AA (>= 4.5).
 */
export function resolveAccessibleButtonText(accentHex: string): {
  textColor: string;
  contrastRatio: number;
  passesAA: boolean;
} {
  const darkText = "#11151C";
  const lightText = "#F4F6FA";
  const darkRatio = getContrastRatio(darkText, accentHex);
  const lightRatio = getContrastRatio(lightText, accentHex);
  const textColor = darkRatio >= lightRatio ? darkText : lightText;
  const contrastRatio = Math.max(darkRatio, lightRatio);
  return {
    textColor,
    contrastRatio,
    passesAA: contrastRatio >= 4.5,
  };
}

export function isAccentAllowedForTheme(accentHex: string, theme: ThemeMode): boolean {
  if (!HEX_COLOR_RE.test(accentHex)) return false;
  const surface = NEXUS_PALETTES[theme].surface1;
  // Accent used as text/icon/border on surface must pass at least 3.0 (UI/large) and button text must pass 4.5
  const onSurface = getContrastRatio(accentHex, surface) >= 3.0;
  const buttonText = resolveAccessibleButtonText(accentHex).passesAA;
  return onSurface && buttonText;
}

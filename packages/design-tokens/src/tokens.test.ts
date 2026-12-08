import { describe, expect, it } from "vitest";
import {
  ACCENT_PRESETS,
  NEXUS_PALETTES,
  getContrastRatio,
  isAccentAllowedForTheme,
  meetsWcagAA,
  resolveAccessibleButtonText,
} from "./index.js";

describe("NEXUS design tokens WCAG AA validation", () => {
  for (const mode of ["dark", "light"] as const) {
    const palette = NEXUS_PALETTES[mode];

    it(`${mode} primary text passes WCAG AA (>= 4.5:1) across background, surface1, surface2`, () => {
      for (const bg of [palette.background, palette.surface1, palette.surface2]) {
        expect(getContrastRatio(palette.text, bg)).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${mode} muted text passes WCAG AA (>= 4.5:1) across background, surface1, surface2`, () => {
      for (const bg of [palette.background, palette.surface1, palette.surface2]) {
        expect(meetsWcagAA(palette.mutedText, bg, "normal-text")).toBe(true);
      }
    });

    it(`${mode} semantic and pillar accents pass >= 4.5:1 on surface1`, () => {
      for (const fg of [
        palette.intelligence,
        palette.development,
        palette.automation,
        palette.success,
        palette.warning,
        palette.error,
      ]) {
        expect(getContrastRatio(fg, palette.surface1)).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it("all accent presets pass theme and button text WCAG AA checks", () => {
    for (const preset of ACCENT_PRESETS) {
      expect(isAccentAllowedForTheme(preset.dark, "dark")).toBe(true);
      expect(isAccentAllowedForTheme(preset.light, "light")).toBe(true);
      expect(resolveAccessibleButtonText(preset.dark).passesAA).toBe(true);
      expect(resolveAccessibleButtonText(preset.light).passesAA).toBe(true);
    }
  });

  it("rejects low-contrast custom accent colors", () => {
    // Near-black on dark surface fails UI contrast
    expect(isAccentAllowedForTheme("#12151B", "dark")).toBe(false);
    // Mid-grey fails button text contrast against both #11151C and #F4F6FA
    expect(isAccentAllowedForTheme("#767676", "light")).toBe(false);
  });
});

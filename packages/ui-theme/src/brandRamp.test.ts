import { describe, expect, it } from 'vitest';

import { buildTheme } from './theme';
import {
  brandRamp,
  hexToRgb,
  isAccentColor,
  lightnesses,
  oklchToRgb,
  rgbToHex,
  rgbToOklch,
} from './brandRamp';

const STEPS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160] as const;

describe('colour conversions', () => {
  it('round-trips through OKLCH', () => {
    for (const hex of ['#0f6cbd', '#b37922', '#ffffff', '#000000', '#6bbe45']) {
      const once = rgbToOklch(hexToRgb(hex));
      const twice = rgbToOklch(oklchToRgb(once));
      expect(twice.l).toBeCloseTo(once.l, 6);
      expect(twice.c).toBeCloseTo(once.c, 6);
      // Gray and black have no meaningful hue to compare.
      if (once.c > 0.001) {
        const distance = Math.abs(((twice.h - once.h + 540) % 360) - 180);
        expect(distance).toBeCloseTo(0, 3);
      }
    }
  });

  it('clamps channels into the displayable range', () => {
    expect(rgbToHex({ r: -20, g: 300, b: 12.6 })).toBe('#00ff0d');
  });

  it('recognizes accent colors', () => {
    expect(isAccentColor('#B37922')).toBe(true);
    expect(isAccentColor('b37922')).toBe(false);
    expect(isAccentColor('#fff')).toBe(false);
    expect(isAccentColor(null)).toBe(false);
  });
});

describe('brand ramp', () => {
  it('gets lighter with every step', () => {
    for (const accent of ['#b37922', '#0078d4', '#e81123', '#107c10', '#ffb900']) {
      const ramp = brandRamp(accent);
      const lightness = STEPS.map((step) => rgbToOklch(hexToRgb(ramp[step])).l);
      for (let index = 1; index < lightness.length; index += 1) {
        expect(lightness[index], `${accent} step ${STEPS[index]}`).toBeGreaterThanOrEqual(lightness[index - 1]);
      }
    }
  });

  it('always produces well-formed colors, whatever the accent', () => {
    for (const accent of ['#ffb900', '#000000', '#ffffff', '#e3008c', '#00cc8a']) {
      const ramp = brandRamp(accent);
      for (const step of STEPS) {
        expect(ramp[step]).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  it('keeps the two primary steps usable on light and dark backgrounds', () => {
    const ramp = brandRamp('#ffb900');
    // A yellow accent cannot stay yellow on white, so step 80 is darkened.
    expect(rgbToOklch(hexToRgb(ramp[80])).l).toBeLessThanOrEqual(0.6);
    // ...and stays light enough to stand out on near-black.
    expect(rgbToOklch(hexToRgb(ramp[100])).l).toBeGreaterThanOrEqual(0.7);
  });

  it('places step 100 between 90 and 110', () => {
    const targets = lightnesses(0.53, 0.7);
    expect(targets[90]).toBeGreaterThan(targets[80]);
    expect(targets[90]).toBeLessThan(targets[100]);
    expect(targets[100]).toBeLessThan(targets[110]);
  });
});

describe('buildTheme', () => {
  it('returns the stock themes without an accent', () => {
    expect(buildTheme('dark', null).colorNeutralBackground1).toBe('#292929');
    expect(buildTheme('light', '#b37922').colorBrandBackground).not.toBe(
      buildTheme('light', null).colorBrandBackground,
    );
  });

  it('uses the Windows fonts', () => {
    expect(buildTheme('light', null).fontFamilyBase).toContain('Segoe UI Variable Text');
  });
});

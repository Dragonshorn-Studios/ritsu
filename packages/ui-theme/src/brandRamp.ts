/**
 * Turns one accent color into the 16-step ramp Fluent UI's themes are built
 * on. The ramp runs from very dark (10) to very light (160); step 80 is the
 * primary color in light themes and step 100 in dark ones, so those two are
 * anchored to the accent's own lightness and the rest are spread around them.
 *
 * Work happens in OKLCH, where a fixed hue and chroma with changing lightness
 * looks like one color getting lighter and darker, which is what a ramp of a
 * single accent should be.
 */
import type { BrandVariants } from '@fluentui/react-components';

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Oklch {
  /** Lightness, 0 (black) to 1 (white). */
  l: number;
  /** Chroma, roughly how saturated the color is. 0 is gray. */
  c: number;
  /** Hue in degrees. */
  h: number;
}

const STEPS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160] as const;
export type BrandStep = (typeof STEPS)[number];

export const ACCENT_PATTERN = /^#[0-9a-f]{6}$/i;

export function isAccentColor(value: unknown): value is string {
  return typeof value === 'string' && ACCENT_PATTERN.test(value);
}

export function hexToRgb(hex: string): Rgb {
  const value = hex.replace('#', '');
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const channel = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** sRGB (0-255) to OKLCH. */
export function rgbToOklch({ r, g, b }: Rgb): Oklch {
  const toLinear = (n: number) => {
    const c = n / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const [l_, m_, s_] = [Math.cbrt(l), Math.cbrt(m), Math.cbrt(s)];
  const lightness = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const b2 = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  const chroma = Math.hypot(a, b2);
  const hue = chroma < 1e-6 ? 0 : ((Math.atan2(b2, a) * 180) / Math.PI + 360) % 360;
  return { l: lightness, c: chroma, h: hue };
}

/** OKLCH to sRGB (0-255). Channels may fall outside that range for colors at the edge of the display's gamut. */
export function oklchToRgb({ l, c, h }: Oklch): Rgb {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b2 = c * Math.sin(rad);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b2;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b2;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b2;
  const [l3, m3, s3] = [l_ ** 3, m_ ** 3, s_ ** 3];
  const toSrgb = (n: number) => {
    const c = n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055;
    return c * 255;
  };
  return {
    r: toSrgb(4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
    g: toSrgb(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
    b: toSrgb(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3),
  };
}

const inGamut = ({ r, g, b }: Rgb) =>
  r >= -0.5 && r <= 255.5 && g >= -0.5 && g <= 255.5 && b >= -0.5 && b <= 255.5;

/** A color's hue and chroma, without its lightness. */
export interface HueAndChroma {
  c: number;
  h: number;
}

/**
 * The color for one step: the given hue at the given lightness, with as
 * much of its chroma as the display can show at that lightness.
 */
export function shade({ c, h }: HueAndChroma, lightness: number): string {
  // Very light and very dark steps keep a little less of the chroma, or
  // they look garish next to the mid tones.
  let chroma = c * (lightness > 0.9 || lightness < 0.2 ? 0.7 : 1);
  let rgb = oklchToRgb({ l: lightness, c: chroma, h });
  while (!inGamut(rgb) && chroma > 0.001) {
    chroma *= 0.92;
    rgb = oklchToRgb({ l: lightness, c: chroma, h });
  }
  return rgbToHex(rgb);
}

/** Lightness of every step, given where the two anchor steps sit. */
export function lightnesses(l80: number, l100: number): Record<BrandStep, number> {
  const clamp = (n: number) => Math.min(0.975, Math.max(0.08, n));
  const spread = l100 - l80;
  return {
    10: clamp(l80 - 0.36),
    20: clamp(l80 - 0.3),
    30: clamp(l80 - 0.24),
    40: clamp(l80 - 0.18),
    50: clamp(l80 - 0.12),
    60: clamp(l80 - 0.07),
    70: clamp(l80 - 0.035),
    80: l80,
    90: l80 + spread * 0.35,
    100: l100,
    110: clamp(l100 + 0.045),
    120: clamp(l100 + 0.09),
    130: clamp(l100 + 0.145),
    140: clamp(l100 + 0.205),
    150: clamp(l100 + 0.275),
    160: clamp(l100 + 0.36),
  };
}

/** A 16-step brand ramp for an accent given as `#rrggbb`. */
export function brandRamp(accent: string): BrandVariants {
  const { l, c, h } = rgbToOklch(hexToRgb(accent));
  // Step 80 has to read as a saturated color on white and step 100 as one
  // on near-black, whatever the accent's own lightness is.
  const l80 = Math.min(0.6, Math.max(0.45, l));
  const l100 = Math.min(0.85, Math.max(0.7, l));
  const targets = lightnesses(l80, l100);
  const base = { c, h };
  const ramp = {} as Record<BrandStep, string>;
  for (const step of STEPS) {
    ramp[step] = shade(base, targets[step]);
  }
  return ramp;
}

/**
 * The Fluent themes Ritsu uses. The desktop app follows the Windows accent
 * color; the extension has no way to read it, so it asks the app for it and
 * otherwise falls back to Fluent's own blue.
 */
import {
  createDarkTheme,
  createLightTheme,
  webDarkTheme,
  webLightTheme,
  type Theme,
} from '@fluentui/react-components';

import { brandRamp, isAccentColor } from './brandRamp';

export type ColorMode = 'light' | 'dark';

/**
 * Windows 11's interface font, with the Windows 10 one as the fallback.
 * `numericStyles` keeps counts and timestamps from jittering as they change.
 */
const FONTS = {
  fontFamilyBase: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  fontFamilyMonospace: '"Cascadia Mono", Consolas, "Courier New", monospace',
  fontFamilyNumeric: '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif',
};

/** A light or dark Fluent theme, brand-colored by `accent` when one is given. */
export function buildTheme(mode: ColorMode, accent: string | null): Theme {
  const base = isAccentColor(accent)
    ? mode === 'dark'
      ? createDarkTheme(brandRamp(accent))
      : createLightTheme(brandRamp(accent))
    : mode === 'dark'
      ? webDarkTheme
      : webLightTheme;
  return { ...base, ...FONTS };
}

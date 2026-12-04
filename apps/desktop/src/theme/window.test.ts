import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webLightTheme } from '@fluentui/react-components';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..');

/** Every capture group of `pattern` in `text`. */
function all(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]!);
}

/** What the sources under a folder read as `var(--name)`, tests left out. */
function variablesRead(folder: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        for (const name of all(readFileSync(path, 'utf8'), /var\((--[\w-]+)/g)) {
          names.add(name);
        }
      }
    }
  };
  walk(folder);
  return names;
}

describe('the window', () => {
  it('leaves drag and drop to the page', () => {
    // Tauri's own drag-and-drop handler, on by default, takes the place of
    // the webview's on Windows, and a drag started in the page never reaches
    // it: an album's tracks could not be put in order. Ritsu listens for none
    // of Tauri's drag events, so it gives up nothing here.
    const config = JSON.parse(readFileSync(join(source, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'));
    expect(config.app.windows.map((window: { dragDropEnabled?: boolean }) => window.dragDropEnabled)).toEqual([false]);
  });

  it('defines every variable its styles read', () => {
    // A variable that nobody defines takes its whole declaration with it,
    // without a word: the markers for dragging a track were never drawn.
    const css = readFileSync(join(here, 'global.css'), 'utf8');
    const defined = new Set(all(css, /(--[\w-]+)\s*:/g));
    for (const token of Object.keys(webLightTheme)) {
      defined.add(`--${token}`);
    }

    const read = variablesRead(source);
    expect(read.size).toBeGreaterThan(0);
    expect([...read].filter((name) => !defined.has(name))).toEqual([]);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { webLightTheme } from '@fluentui/react-components';
import { describe, expect, it } from 'vitest';

import { AppProvider } from './AppProvider';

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

  it('lets the window show the pictures of both sites, packed and in development alike', () => {
    // A host the policy leaves out shows as a broken image, without a word.
    const config = JSON.parse(readFileSync(join(source, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'));
    const pictures = (policy: string) => policy.split(';').map((part) => part.trim()).find((part) => part.startsWith('img-src '));
    for (const policy of [config.app.security.csp, config.app.security.devCsp]) {
      expect(pictures(policy)).toBe("img-src 'self' data: blob: https://i.ytimg.com https://img.youtube.com https://*.sndcdn.com");
    }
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

  it('gives its root provider its size as a style, never as a class', () => {
    // Fluent copies the provider's class onto every portal it opens, so a
    // size in a class is a sheet over the window for every tooltip. A server
    // render is as near as the tests, which have no document, come to it.
    const html = renderToStaticMarkup(
      createElement(AppProvider, { theme: webLightTheme, children: 'Content' }),
    );
    const root = html.slice(0, html.indexOf('>'));
    expect(root).toMatch(/ style="[^"]*height:100%/);
    expect(root).toMatch(/ style="[^"]*background-color:transparent/);
  });
});

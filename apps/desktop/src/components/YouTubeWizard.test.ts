import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SSRProvider } from '@fluentui/react-components';

const { mockSettings } = vi.hoisted(() => ({
  mockSettings: {
    libraryDir: 'C:/Music',
    layoutTemplate: '{album_artist}/{album}/{track} - {title}',
    audioQuality: 'vbr0' as const,
    themeMode: 'system' as const,
    useSystemAccent: true,
    notifications: true,
    chromeExtensionIds: [],
    autoRegisterHost: true,
    saveAlbumArtFile: false,
    checkForUpdates: true,
    youtubeSlowMode: false,
    youtubeCookies: {
      mode: 'off' as const,
      browser: null,
      profile: null,
      container: null,
      filePath: null,
    },
    youtubePoToken: {
      mode: 'off' as const,
      externalUrl: 'http://127.0.0.1:4416',
    },
  },
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

vi.mock('@fluentui/react-components', async (original) => ({
  ...(await original<typeof import('@fluentui/react-components')>()),
  DialogSurface: ({ children }: { children?: unknown }) =>
    createElement('div', { role: 'dialog' }, children as never),
}));

vi.mock('../lib/ritsu', () => ({
  DEFAULT_SETTINGS: mockSettings,
  useRitsu: () => ({
    settings: mockSettings,
    updateSettings: vi.fn(),
    potProgress: null,
    notify: vi.fn(),
    report: vi.fn(),
  }),
}));

import { YouTubeWizard } from './YouTubeWizard';

const renderWizard = (open: boolean) =>
  renderToStaticMarkup(
    createElement(SSRProvider, null, createElement(YouTubeWizard, { open, onClose: () => undefined })),
  );

describe('YouTubeWizard', () => {
  it('renders nothing when closed', () => {
    expect(renderWizard(false)).toBe('');
  });

  it('renders all five setup steps and overview content when open', () => {
    const html = renderWizard(true);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('YouTube setup wizard');
    expect(html).toContain('Keep YouTube downloads reliable');
    for (const label of ['Overview', 'Slow mode', 'Cookies', 'PO Token', 'Verify']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('Next');
  });

  it('keeps desktop TypeScript settings fields in step with Rust config.rs', () => {
    const rustConfig = readFileSync(
      new URL('../../../../crates/ritsu-core/src/config.rs', import.meta.url),
      'utf8',
    );
    for (const field of [
      'youtube_slow_mode',
      'youtube_cookies',
      'youtube_po_token',
      'file_path',
      'external_url',
      'ManagedNode',
    ]) {
      expect(rustConfig, `missing ${field} in config.rs`).toContain(field);
    }
    const rustEvents = readFileSync(
      new URL('../../../../crates/ritsu-core/src/events.rs', import.meta.url),
      'utf8',
    );
    expect(rustEvents).toContain('pot://progress');
  });
});

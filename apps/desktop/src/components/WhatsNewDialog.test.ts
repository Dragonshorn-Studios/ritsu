import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SSRProvider } from '@fluentui/react-components';

vi.mock('@fluentui/react-components', async (original) => ({
  ...(await original<typeof import('@fluentui/react-components')>()),
  DialogSurface: ({ children }: { children?: unknown }) =>
    createElement('div', { role: 'dialog' }, children as never),
}));

import { WhatsNewDialog } from './WhatsNewDialog';
import { RELEASES } from '../lib/whatsnew';

const render = (open: boolean, releases = RELEASES.slice(0, 2), previousVersion: string | null = null) =>
  renderToStaticMarkup(
    createElement(SSRProvider, null, createElement(WhatsNewDialog, { open, releases, previousVersion, onClose: () => undefined })),
  );

describe('WhatsNewDialog', () => {
  it('renders nothing when closed or empty', () => {
    expect(render(false)).toBe('');
    expect(render(true, [])).toBe('');
  });

  it('renders a single version heading and highlights', () => {
    const single = RELEASES.slice(0, 1);
    const html = render(true, single);
    expect(html).toContain('What&#x27;s new in Ritsu 0.1.16');
    expect(html).toContain('Latest');
    expect(html).toContain('Name a release on MusicBrainz by its link');
    expect(html).toContain('Got it');
  });

  it('renders a cumulative catch-up heading naming the previous version', () => {
    const html = render(true, RELEASES.slice(0, 3), '0.1.13');
    expect(html).toContain('What&#x27;s new since Ritsu 0.1.13');
    expect(html).toContain('Ritsu 0.1.16');
    expect(html).toContain('Ritsu 0.1.15');
    expect(html).toContain('Ritsu 0.1.14');
    expect(html).toContain('Skip tracks not matched by MusicBrainz');
  });
});

import { describe, expect, it } from 'vitest';

import { potNotice } from './potProgress';
import type { PotProgress } from './types';

const progress = (target: PotProgress['target'], phase: PotProgress['phase'], message: string | null = null): PotProgress => ({
  target,
  phase,
  message,
});

describe('what a PO Token install tells the user', () => {
  it('says nothing while the install runs', () => {
    for (const phase of ['download', 'verify', 'extract', 'npm', 'build'] as const) {
      expect(potNotice(progress('server', phase, 'Downloading bgutil 2.0.2…')), phase).toBeNull();
    }
    expect(potNotice(progress('plugin', 'download', 'Downloading yt-dlp plugin…'))).toBeNull();
  });

  it('tells of each install that ended well, naming what was installed', () => {
    expect(potNotice(progress('server', 'done'))).toEqual({
      text: 'PO Token server is installed',
      intent: 'success',
    });
    expect(potNotice(progress('plugin', 'done'))).toEqual({
      text: 'PO Token yt-dlp plugin is installed',
      intent: 'success',
    });
  });

  it('tells why one failed, and has words of its own when nothing was said', () => {
    expect(potNotice(progress('server', 'failed', 'Node.js 22 or newer was not found on PATH.'))).toEqual({
      text: 'Node.js 22 or newer was not found on PATH.',
      intent: 'error',
    });
    expect(potNotice(progress('plugin', 'failed'))).toEqual({
      text: 'Could not install PO Token yt-dlp plugin.',
      intent: 'error',
    });
  });
});

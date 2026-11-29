import { describe, expect, it } from 'vitest';

import type { Job } from '@ritsu/protocol';

import { downloadsOf, settledView, singleAlbum, tagsOf, videoOf } from '../src/popup/page';

const job = (overrides: Partial<Job>): Job => ({
  id: 1,
  url: 'https://youtu.be/dQw4w9WgXcQ',
  videoId: 'dQw4w9WgXcQ',
  title: 'Rick Astley - Never Gonna Give You Up',
  track: {
    title: 'Never Gonna Give You Up',
    artist: 'Rick Astley',
    album: '',
    albumArtist: '',
    trackNumber: null,
    year: null,
    genre: '',
  },
  status: 'done',
  progress: 1,
  speedBps: null,
  etaSec: null,
  error: null,
  filePath: 'Rick Astley/01 - Never Gonna Give You Up.mp3',
  source: 'extension',
  batchId: null,
  batchTitle: null,
  thumbnail: null,
  durationSec: 213,
  createdAt: 1790000000,
  updatedAt: 1790000213,
  finishedAt: 1790000213,
  ...overrides,
});

describe('a single', () => {
  it('is filed under its title, without touching the tags it was given', () => {
    const track = job({}).track;
    const tags = tagsOf(track, true);
    expect(tags.album).toBe('Never Gonna Give You Up (Single)');
    expect(track.album).toBe('');
    expect(tagsOf(track, false)).toBe(track);
    expect(singleAlbum('  Song  ')).toBe('Song (Single)');
  });
});

describe('settledView', () => {
  it('prefers a download that is still running', () => {
    const downloading = job({ id: 2, status: 'downloading', progress: 0.4 });
    expect(settledView([job({}), downloading])).toEqual({ kind: 'working', jobs: [downloading] });
  });

  it('shows a finished download, and nothing for one that failed', () => {
    const saved = job({});
    expect(settledView([saved])).toEqual({ kind: 'saved', job: saved });
    expect(settledView([job({ status: 'failed', error: 'nope' })])).toBeNull();
    expect(settledView([])).toBeNull();
  });
});

describe('downloadsOf', () => {
  it('finds a playlist entry’s download through any spelling of its link, preferring one still running', () => {
    const entries = [
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', title: 'A', channel: null, durationSec: null },
      { url: 'https://www.youtube.com/watch?v=abc123DEF-_', title: 'B', channel: null, durationSec: null },
      { url: 'https://example.com/other', title: 'C', channel: null, durationSec: null },
    ];
    const downloads = downloadsOf(
      entries,
      [job({}), job({ id: 3, url: 'https://example.com/other', videoId: '' })],
    );
    expect([...downloads.keys()]).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', 'https://example.com/other']);

    const running = job({ id: 4, url: 'https://youtu.be/dQw4w9WgXcQ', status: 'queued', progress: 0 });
    expect(downloadsOf(entries, [job({}), running]).get(entries[0]!.url)?.id).toBe(4);
  });
});

describe('videoOf', () => {
  it('describes the video a download came from', () => {
    expect(videoOf(job({}))).toMatchObject({
      kind: 'track',
      url: 'https://youtu.be/dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
      title: 'Rick Astley - Never Gonna Give You Up',
      durationSec: 213,
      channel: null,
    });
  });
});

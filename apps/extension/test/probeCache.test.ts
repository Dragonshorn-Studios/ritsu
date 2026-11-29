import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProbeResult } from '@ritsu/protocol';

import { MAX_AGE_MS, MAX_ENTRIES, ProbeCache, type StorageArea } from '../src/popup/probeCache';

const answer = (id: string): ProbeResult => ({
  kind: 'track',
  url: `https://youtu.be/${id}`,
  videoId: id,
  title: `Video ${id}`,
  track: {
    title: `Song ${id}`,
    artist: 'Artist',
    album: '',
    albumArtist: '',
    trackNumber: null,
    year: null,
    genre: '',
  },
  durationSec: 100,
  thumbnail: null,
  channel: 'Artist',
});

/** The session storage as a plain map, on a clock the test sets. */
function storage(): StorageArea & { data: Map<string, unknown>; advance(ms: number): void } {
  const data = new Map<string, unknown>();
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    data,
    get: async (keys) => {
      const wanted = keys === null ? [...data.keys()] : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(wanted.filter((key) => data.has(key)).map((key) => [key, data.get(key)]));
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) {
        data.set(key, structuredClone(value));
      }
    },
    remove: async (keys) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        data.delete(key);
      }
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ProbeCache', () => {
  it('gives back a fresh answer, and only for the page it was given for', async () => {
    const area = storage();
    const cache = new ProbeCache(area);
    expect(await cache.read('video:a')).toBeNull();

    await cache.write('video:a', answer('a'));
    expect(await cache.read('video:a')).toEqual(answer('a'));
    expect(await cache.read('video:b')).toBeNull();
  });

  it('forgets answers after an hour', async () => {
    const area = storage();
    const cache = new ProbeCache(area);
    await cache.write('video:a', answer('a'));
    area.advance(MAX_AGE_MS - 1);
    expect(await cache.read('video:a')).toEqual(answer('a'));
    area.advance(1);
    expect(await cache.read('video:a')).toBeNull();
  });

  it('keeps what belongs to others, and ignores what is not an answer', async () => {
    const area = storage();
    const cache = new ProbeCache(area);
    await cache.write('video:a', answer('a'));
    area.data.set('accent', '#ff0000');
    area.data.set('probe:video:b', { nope: true });
    area.data.set('probe:video:c', { probedAt: 1, result: { kind: 'nonsense' } });

    expect(await cache.read('video:b')).toBeNull();
    expect(await cache.read('video:c')).toBeNull();
    await cache.write('video:d', answer('d'));
    expect(area.data.get('accent')).toBe('#ff0000');
  });

  it('keeps the latest answers for twenty pages', async () => {
    const area = storage();
    const cache = new ProbeCache(area);
    for (let index = 0; index <= MAX_ENTRIES; index += 1) {
      area.advance(1);
      await cache.write(`video:${index}`, answer(String(index)));
    }
    expect(await cache.read('video:0')).toBeNull();
    expect(await cache.read(`video:${MAX_ENTRIES}`)).toEqual(answer(String(MAX_ENTRIES)));
    expect([...area.data.keys()].filter((key) => key.startsWith('probe:'))).toHaveLength(MAX_ENTRIES);
  });

  it('costs nothing when the storage refuses', async () => {
    const refusing: StorageArea = {
      get: async () => {
        throw new Error('storage is not available');
      },
      set: async () => {
        throw new Error('quota');
      },
      remove: async () => {
        throw new Error('gone');
      },
    };
    const cache = new ProbeCache(refusing);
    await expect(cache.read('video:a')).resolves.toBeNull();
    await expect(cache.write('video:a', answer('a'))).resolves.toBeUndefined();
  });

  it('keeps to twenty pages even when two writes overlap', async () => {
    const area = storage();
    // A storage that has read, then answers a moment later, as a real one
    // does: two writes in flight then both work from what was there before either.
    const slow: StorageArea = {
      get: async (keys) => {
        const snapshot = await area.get(keys);
        await new Promise((done) => setTimeout(done, 5));
        return snapshot;
      },
      set: (items) => area.set(items),
      remove: (keys) => area.remove(keys),
    };
    const cache = new ProbeCache(slow);
    for (let index = 0; index < MAX_ENTRIES; index += 1) {
      area.advance(1);
      await cache.write(`video:${index}`, answer(String(index)));
    }
    // Each write, pruning on its own view, would spare a different old page.
    area.advance(1);
    await Promise.all([cache.write('video:new', answer('new')), cache.write('video:newer', answer('newer'))]);
    const kept = [...area.data.keys()].filter((key) => key.startsWith('probe:'));
    expect(kept).toHaveLength(MAX_ENTRIES);
    expect(kept).toContain('probe:video:new');
    expect(kept).toContain('probe:video:newer');
  });
});

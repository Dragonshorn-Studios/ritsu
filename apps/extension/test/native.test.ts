import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Port } from '../src/shared/browser';

const listeners = { message: [] as Array<(message: unknown) => void>, disconnect: [] as Array<() => void> };
let lastError: { message?: string } | undefined;

/** A stand-in for the port the browser would hand over. */
const fakePort: Port = {
  postMessage: vi.fn(),
  disconnect: vi.fn(),
  onMessage: { addListener: (listener) => listeners.message.push(listener) },
  onDisconnect: { addListener: (listener) => listeners.disconnect.push(listener) },
};

interface ChromeStub {
  runtime: {
    id: string;
    connectNative: () => Port;
    lastError?: { message?: string };
    onInstalled: { addListener: () => void };
  };
}

const chromeStub = (): ChromeStub => ({
  runtime: {
    id: 'pmjjiiomgboaakoalafabipmcolapjjb',
    connectNative: () => fakePort,
    get lastError() {
      return lastError;
    },
    onInstalled: { addListener: () => undefined },
  },
});
/** One object for the whole file: the module under test keeps whatever it saw first, so tests change this in place. */
const stub: ChromeStub = chromeStub();

const install = (chrome: unknown) =>
  vi.stubGlobal('chrome', Object.assign(chrome as object, {
    tabs: { query: vi.fn() },
    contextMenus: { create: vi.fn(), onClicked: { addListener: () => undefined } },
    action: { setBadgeText: vi.fn() },
  }));

const job = (overrides: Record<string, unknown>) => ({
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
  status: 'queued',
  progress: 0,
  speedBps: null,
  etaSec: null,
  error: null,
  filePath: null,
  source: 'extension',
  batchId: null,
  batchTitle: null,
  thumbnail: null,
  durationSec: 213,
  createdAt: 1790000000,
  updatedAt: 1790000000,
  finishedAt: null,
  ...overrides,
});

/** What the app sends back for a request, framed as the host relays it. */
const reply = (id: number, data: unknown) => listeners.message[0]?.({ id, ok: true, data });

async function connect() {
  const { RitsuConnection } = await import('../src/shared/native');
  const events: unknown[] = [];
  const disconnects: unknown[] = [];
  const connection = RitsuConnection.open(
    (jobs) => events.push(jobs),
    (error) => disconnects.push(error),
  );
  return { connection, events, disconnects };
}

beforeEach(() => {
  listeners.message = [];
  listeners.disconnect = [];
  lastError = undefined;
  vi.stubGlobal('browser', undefined);
  stub.runtime.connectNative = () => fakePort;
  install(stub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RitsuConnection', () => {
  it('matches answers to requests and checks their shape', async () => {
    const { connection, events } = await connect();
    const ping = connection.ping();
    expect(fakePort.postMessage).toHaveBeenCalledWith({ id: 1, type: 'ping' });
    reply(1, { version: '0.1.0', accent: null, dev: false });
    await expect(ping).resolves.toEqual({ version: '0.1.0', accent: null, dev: false });

    // An answer of an unknown shape is refused, and what is wrong with it is
    // said: whoever opens the console can tell what the app sent.
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const probe = connection.probe('https://youtu.be/x');
    reply(2, { kind: 'track', nonsense: true });
    await expect(probe).rejects.toMatchObject({ code: 'internal' });
    expect(warned).toHaveBeenLastCalledWith(
      'Ritsu answered request 2 in a shape this extension does not know:',
      expect.stringContaining('at url'),
    );

    // A message that is neither an event nor an answer is said and ignored:
    // it is nothing to act on, but a list of jobs that quietly stops
    // updating is hard to explain without it.
    listeners.message[0]?.({ hello: 'there' });
    expect(warned).toHaveBeenLastCalledWith(
      'Ritsu sent what this extension does not know. It is ignored:',
      expect.stringContaining('at ok'),
    );
    expect(events).toEqual([]);
    warned.mockRestore();
    connection.close();
  });

  it("turns the app's refusals into errors with their code", async () => {
    const { connection } = await connect();
    const request = connection.enqueue([{ url: 'https://youtu.be/x', track: null }]);
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: { code: 'engine_missing', message: 'yt-dlp is not installed yet.' },
    });
    await expect(request).rejects.toMatchObject({
      code: 'engine_missing',
      message: 'yt-dlp is not installed yet.',
    });
    connection.close();
  });

  it('omits an empty cover field on ordinary downloads', async () => {
    const { connection } = await connect();
    const request = connection.enqueue([{ url: 'https://youtu.be/x', track: null, cover: undefined }]);
    const sent = vi.mocked(fakePort.postMessage).mock.lastCall?.[0] as {
      id: number;
      type: string;
      items: Record<string, unknown>[];
    };
    expect(sent).toEqual({ id: 1, type: 'enqueue', items: [{ url: 'https://youtu.be/x', track: null }] });
    expect(Object.keys(sent.items[0] ?? {})).not.toContain('cover');
    reply(1, [job({ id: 4 })]);
    await expect(request).resolves.toMatchObject([{ id: 4 }]);
    connection.close();
  });

  it('retries enqueue without cover when an older app rejects the unknown cover field', async () => {
    const { connection, disconnects } = await connect();
    const request = connection.enqueue([
      {
        url: 'https://youtu.be/x',
        track: null,
        cover: { isCover: true, originalArtist: 'The Beatles' },
      },
    ]);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: 'enqueue',
      items: [
        {
          url: 'https://youtu.be/x',
          track: null,
          cover: { isCover: true, originalArtist: 'The Beatles' },
        },
      ],
    });
    // What an older app (0.1.1-0.1.8) answers when EnqueueItem has deny_unknown_fields.
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `cover`, expected one of `url`, `track`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    const retry = vi.mocked(fakePort.postMessage).mock.lastCall?.[0] as {
      id: number;
      type: string;
      items: Record<string, unknown>[];
    };
    expect(retry).toEqual({ id: 2, type: 'enqueue', items: [{ url: 'https://youtu.be/x', track: null }] });
    expect(Object.keys(retry.items[0] ?? {})).not.toContain('cover');
    reply(2, [job({ id: 5 })]);
    await expect(request).resolves.toMatchObject([{ id: 5 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('also retries enqueue without cover when a pre-0.1.1 app refuses it under no id', async () => {
    const { connection, disconnects } = await connect();
    const request = connection.enqueue([
      {
        url: 'https://youtu.be/x',
        track: null,
        cover: { isCover: true, originalArtist: 'The Beatles' },
      },
    ]);
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `cover`, expected one of `url`, `track`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null }],
    });
    reply(2, [job({ id: 6 })]);
    await expect(request).resolves.toMatchObject([{ id: 6 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('does not retry enqueue on a real validation error for cover', async () => {
    const { connection } = await connect();
    const before = vi.mocked(fakePort.postMessage).mock.calls.length;
    const request = connection.enqueue([
      {
        url: 'https://youtu.be/x',
        track: null,
        cover: { isCover: true, originalArtist: 'x'.repeat(501) },
      },
    ]);
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'The original artist is too long (500 characters at most).',
      },
    });
    await expect(request).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'The original artist is too long (500 characters at most).',
    });
    expect(vi.mocked(fakePort.postMessage).mock.calls.length).toBe(before + 1);
    connection.close();
  });

  it('sends the album cover a lookup found with the download, and nothing when none was found', async () => {
    const { connection } = await connect();
    const request = connection.enqueue([{ url: 'https://youtu.be/x', track: null, coverUrl: undefined }]);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null }],
    });
    reply(1, [job({})]);
    await expect(request).resolves.toMatchObject([{ id: 1 }]);

    const coverUrl = 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front';
    const withCover = connection.enqueue([{ url: 'https://youtu.be/x', track: null, coverUrl }]);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null, coverUrl }],
    });
    reply(2, [job({})]);
    await expect(withCover).resolves.toMatchObject([{ id: 1 }]);
    connection.close();
  });

  it('retries enqueue without the album cover when an app from before it refuses it, keeping the cover mark', async () => {
    const { connection, disconnects } = await connect();
    const mark = { isCover: false, originalArtist: '' };
    const request = connection.enqueue([
      {
        url: 'https://youtu.be/x',
        track: null,
        cover: mark,
        coverUrl: 'https://coverartarchive.org/release/x/front',
      },
    ]);
    // What an app up to 0.1.10 answers: it knows `cover`, but not `coverUrl`.
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `coverUrl`, expected one of `url`, `track`, `cover`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null, cover: mark }],
    });
    reply(2, [job({ id: 7 })]);
    await expect(request).resolves.toMatchObject([{ id: 7 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('retries enqueue without the cover mark or the album cover when an app from before both refuses it under no id', async () => {
    const { connection, disconnects } = await connect();
    const request = connection.enqueue([
      {
        url: 'https://youtu.be/x',
        track: null,
        cover: { isCover: true, originalArtist: 'The Beatles' },
        coverUrl: 'https://coverartarchive.org/release/x/front',
      },
    ]);
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `cover`, expected one of `url`, `track`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    // An app that does not know the mark does not know the cover address either.
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null }],
    });
    reply(2, [job({ id: 8 })]);
    await expect(request).resolves.toMatchObject([{ id: 8 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('sends the tracks of one album under its name, and no name at all for tracks sent without one', async () => {
    const { connection } = await connect();
    const items = [
      { url: 'https://soundcloud.com/lonealpha/virtual-paradise/one', track: null },
      { url: 'https://soundcloud.com/lonealpha/virtual-paradise/two', track: null },
    ];
    const album = connection.enqueue(items, ' Virtual Paradise ');
    // What is sent is what the app keeps, so the name goes as it reads.
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 1, type: 'enqueue', items, batchTitle: 'Virtual Paradise' });
    reply(1, [job({ id: 10, batchId: 'b1', batchTitle: 'Virtual Paradise' })]);
    await expect(album).resolves.toMatchObject([{ id: 10, batchId: 'b1' }]);

    // A name of nothing but spaces says nothing: the tracks are not a batch.
    const blank = connection.enqueue(items, '  ');
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 2, type: 'enqueue', items });
    reply(2, [job({ id: 10 })]);
    await expect(blank).resolves.toHaveLength(1);
    const plain = connection.enqueue(items);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 3, type: 'enqueue', items });
    reply(3, [job({ id: 10 })]);
    await expect(plain).resolves.toHaveLength(1);
    connection.close();
  });

  it('asks again without the name when an app from before it refuses it, keeping the cover and the album cover', async () => {
    const { connection, disconnects } = await connect();
    const mark = { isCover: false, originalArtist: '' };
    const coverUrl = 'https://coverartarchive.org/release/x/front';
    const request = connection.enqueue([{ url: 'https://youtu.be/x', track: null, cover: mark, coverUrl }], 'Virtual Paradise');
    const sent = vi.mocked(fakePort.postMessage).mock.lastCall?.[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ id: 1, batchTitle: 'Virtual Paradise' });
    // The downloads go before the name: an app names the first field it
    // does not know, in the order sent.
    expect(Object.keys(sent)).toEqual(['id', 'type', 'items', 'batchTitle']);
    // What an app up to 0.1.11 answers: it knows both covers, but not the name.
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown field `batchTitle`, expected `id` or `items`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null, cover: mark, coverUrl }],
    });
    reply(2, [job({ id: 11 })]);
    await expect(request).resolves.toMatchObject([{ id: 11 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('leaves the name off too when an app from before the album cover refuses that, since it is from before the name as well', async () => {
    const { connection, disconnects } = await connect();
    const mark = { isCover: false, originalArtist: '' };
    const request = connection.enqueue(
      [{ url: 'https://youtu.be/x', track: null, cover: mark, coverUrl: 'https://coverartarchive.org/release/x/front' }],
      'Virtual Paradise',
    );
    // What an app up to 0.1.10 answers.
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `coverUrl`, expected one of `url`, `track`, `cover`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'enqueue',
      items: [{ url: 'https://youtu.be/x', track: null, cover: mark }],
    });
    reply(2, [job({ id: 12 })]);
    await expect(request).resolves.toMatchObject([{ id: 12 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('leaves the name off when an app from before the cover mark refuses everything under no id', async () => {
    const { connection, disconnects } = await connect();
    const request = connection.enqueue(
      [{ url: 'https://youtu.be/x', track: null, cover: { isCover: true, originalArtist: 'The Beatles' } }],
      'Virtual Paradise',
    );
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown field `cover`, expected one of `url`, `track`, `title`, `thumbnail`, `durationSec`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 2, type: 'enqueue', items: [{ url: 'https://youtu.be/x', track: null }] });
    reply(2, [job({ id: 13 })]);
    await expect(request).resolves.toMatchObject([{ id: 13 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('leaves the name off when an app from before it refuses that under no id, as an album’s tracks alone are sent', async () => {
    const { connection, disconnects } = await connect();
    const items = [{ url: 'https://soundcloud.com/forss/city-ports', track: null }];
    const request = connection.enqueue(items, 'Soulhack');
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown field `batchTitle`, expected `id` or `items`).',
      },
    });
    await Promise.resolve();
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 2, type: 'enqueue', items });
    reply(2, [job({ id: 14 })]);
    await expect(request).resolves.toMatchObject([{ id: 14 }]);
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('does not retry enqueue when the album cover is refused for where it is', async () => {
    const { connection } = await connect();
    const request = connection.enqueue([
      { url: 'https://youtu.be/x', track: null, coverUrl: 'https://i.ytimg.com/vi/x/maxresdefault.jpg' },
    ]);
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: { code: 'invalid_request', message: 'An album cover can only come from the Cover Art Archive.' },
    });
    await expect(request).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'An album cover can only come from the Cover Art Archive.',
    });
    expect(vi.mocked(fakePort.postMessage).mock.calls.length).toBe(1);
    connection.close();
  });

  it('does not retry enqueue when nothing it sent would be left off, as asking again could only be refused again', async () => {
    const { connection } = await connect();
    const request = connection.enqueue([{ url: 'https://youtu.be/x', track: null }]);
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown field `cover`, expected one of `url`, `track`).',
      },
    });
    // Said before the refusal is waited for: asked again, the asking would
    // never be answered here, and the waiting would be all that showed it.
    await Promise.resolve();
    expect(vi.mocked(fakePort.postMessage).mock.calls.length).toBe(1);
    await expect(request).rejects.toMatchObject({ code: 'invalid_request' });
    expect(vi.mocked(fakePort.postMessage).mock.calls.length).toBe(1);
    connection.close();
  });

  it('asks for the history of links and gets jobs back', async () => {
    const { connection } = await connect();
    const history = connection.history(['https://youtu.be/x', 'https://youtu.be/y']);
    expect(fakePort.postMessage).toHaveBeenCalledWith({
      id: 1,
      type: 'history',
      urls: ['https://youtu.be/x', 'https://youtu.be/y'],
    });
    reply(1, [job({ id: 9, status: 'done', progress: 1 })]);
    await expect(history).resolves.toMatchObject([{ id: 9, status: 'done' }]);
    connection.close();
  });

  it('asks whom a song was originally by and gets candidates back', async () => {
    const { connection } = await connect();
    const found = connection.findOriginal('Here We Go');
    expect(fakePort.postMessage).toHaveBeenCalledWith({ id: 1, type: 'findOriginal', title: 'Here We Go' });
    const candidate = { artist: 'The Beatles', title: 'The Beatles - Here We Go (Official Video)', channel: null };
    reply(1, [candidate]);
    await expect(found).resolves.toEqual([candidate]);
    connection.close();
  });

  it('asks MusicBrainz, through the app, for a track and then for the album of a match', async () => {
    const { connection } = await connect();
    const found = connection.lookup('Numb/Encore', 'Linkin Park; Jay-Z', 205);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: 'lookup',
      title: 'Numb/Encore',
      artist: 'Linkin Park; Jay-Z',
      durationSec: 205,
    });
    const match = {
      recordingId: 'daccb724-8023-432a-854c-e0accb6c8678',
      title: 'Numb / Encore',
      artists: 'Jay-Z; Linkin Park',
      disambiguation: 'explicit',
      album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
      year: 2004,
      trackNumber: 4,
      trackCount: 7,
      releaseType: 'ep',
      country: 'US',
      releaseId: '75886e2f-929f-4490-b1b1-bcf6ceec5714',
      releaseGroupId: '8ef859e3-feb2-4dd1-93da-22b91280d768',
      lengthSec: 205,
      score: 81,
    };
    reply(1, [match]);
    await expect(found).resolves.toEqual([match]);

    // A title alone is asked for alone, and an empty artist is no artist.
    const bare = connection.lookup('Here We Go', '');
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 2, type: 'lookup', title: 'Here We Go' });
    reply(2, []);
    await expect(bare).resolves.toEqual([]);

    const details = connection.lookupRelease(match.releaseId, match.releaseGroupId);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 3,
      type: 'lookupRelease',
      releaseId: match.releaseId,
      releaseGroupId: match.releaseGroupId,
    });
    const album = {
      albumArtists: 'Jay-Z; Linkin Park',
      genres: ['Nu metal'],
      cover: 'data:image/jpeg;base64,/9j/',
      coverUrl: 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front',
    };
    reply(3, album);
    await expect(details).resolves.toEqual(album);
    connection.close();
  });

  it('takes an older app’s refusal of the MusicBrainz lookup as "unsupported", not as trouble', async () => {
    const { connection, disconnects } = await connect();
    const found = connection.lookup('Here We Go');
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `lookup`, expected …).',
      },
    });
    await expect(found).rejects.toMatchObject({ code: 'unsupported' });
    // Also when the refusal comes under no id, as a pre-0.1.1 app sends it.
    const details = connection.lookupRelease('a09e24b5-e50c-4129-bc00-ff56a198dbbf');
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `lookupRelease`, expected …).',
      },
    });
    await expect(details).rejects.toMatchObject({ code: 'unsupported' });
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('asks for an album by its name and the number of its tracks, and for the release chosen by its ids', async () => {
    const { connection } = await connect();
    const found = connection.lookupAlbum('Clair Obscur: Expedition 33', 174);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: 'lookupAlbum',
      title: 'Clair Obscur: Expedition 33',
      trackCount: 174,
    });
    const match = {
      releaseId: 'e07a1cd6-c286-4f81-a770-5cbcdb57f370',
      releaseGroupId: 'd9f43de3-6c67-46e2-bfb7-9c398167fe41',
      title: 'Clair Obscur: Expedition 33: Original Soundtrack',
      artists: 'Lorien Testard',
      year: 2025,
      releaseType: 'album',
      trackCount: 154,
    };
    reply(1, [match]);
    await expect(found).resolves.toEqual([match]);

    const release = connection.lookupAlbumRelease(match.releaseId, match.releaseGroupId);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({
      id: 2,
      type: 'lookupAlbumRelease',
      releaseId: match.releaseId,
      releaseGroupId: match.releaseGroupId,
    });
    // An answer that is not a release is trouble, not a release with nothing in it.
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    reply(2, { title: 'A release with nothing said of its tracks' });
    await expect(release).rejects.toMatchObject({ code: 'internal' });
    warned.mockRestore();

    const whole = connection.lookupAlbumRelease(match.releaseId);
    expect(fakePort.postMessage).toHaveBeenLastCalledWith({ id: 3, type: 'lookupAlbumRelease', releaseId: match.releaseId });
    const bare = { title: '', year: null, tracks: [], albumArtists: '', genres: [], cover: null, coverUrl: null };
    reply(3, bare);
    await expect(whole).resolves.toEqual(bare);
    connection.close();
  });

  it('takes an older app’s refusal of an album lookup as "unsupported", not as trouble', async () => {
    const { connection, disconnects } = await connect();
    const found = connection.lookupAlbum('Here We Go', 12);
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `lookupAlbum`, expected …).',
      },
    });
    await expect(found).rejects.toMatchObject({ code: 'unsupported' });
    const release = connection.lookupAlbumRelease('e07a1cd6-c286-4f81-a770-5cbcdb57f370');
    listeners.message[0]?.({
      id: 2,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `lookupAlbumRelease`, expected …).',
      },
    });
    await expect(release).rejects.toMatchObject({ code: 'unsupported' });
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('says plainly when MusicBrainz could not be asked', async () => {
    const { connection } = await connect();
    const found = connection.lookup('Here We Go');
    listeners.message[0]?.({
      id: 1,
      ok: false,
      error: { code: 'unavailable', message: 'MusicBrainz is busy right now. Try again in a moment.' },
    });
    await expect(found).rejects.toMatchObject({
      code: 'unavailable',
      message: 'MusicBrainz is busy right now. Try again in a moment.',
    });
    connection.close();
  });

  it('takes an older app’s refusal of the lookup (with or without id) as "unsupported", not as trouble', async () => {
    const { connection, disconnects } = await connect();
    const withoutId = connection.findOriginal('Here We Go');
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `findOriginal`).',
      },
    });
    await expect(withoutId).rejects.toMatchObject({ code: 'unsupported' });

    // An app from 0.1.1-0.1.8 echoes the id on parse errors.
    const withId = connection.findOriginal('Here We Go');
    listeners.message[0]?.({
      id: 2,
      ok: false,
      error: {
        code: 'invalid_request',
        message:
          'Ritsu did not understand that request (unknown variant `findOriginal`, expected one of `ping`, `probe`, `enqueue`, `jobs`, `history`, `cancel`, `show`).',
      },
    });
    await expect(withId).rejects.toMatchObject({ code: 'unsupported' });

    // A real validation failure from a newer app stays invalid_request.
    const blank = connection.findOriginal('   ');
    listeners.message[0]?.({
      id: 3,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Name the song to look for its original artist.',
      },
    });
    await expect(blank).rejects.toMatchObject({ code: 'invalid_request' });
    expect(disconnects).toEqual([]);
    connection.close();
  });

  it('takes a refusal under no id as "the app does not know that request" while only an optional request waits', async () => {
    const { connection, disconnects } = await connect();
    const history = connection.history(['https://youtu.be/x']);
    const ping = connection.ping();
    // What an app from before the history request answers: it cannot say which request it refused.
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `history`).',
      },
    });
    await expect(history).rejects.toMatchObject({ code: 'unsupported' });
    expect(disconnects).toEqual([]);
    // Everything else carries on.
    reply(2, { version: '0.1.0', accent: null, dev: false });
    await expect(ping).resolves.toMatchObject({ version: '0.1.0' });
    connection.close();
  });

  it('answers each refusal under no id with one optional request, however many wait', async () => {
    const { connection, disconnects } = await connect();
    const first = connection.history(['https://youtu.be/x']);
    const ping = connection.ping();
    const second = connection.history(['https://youtu.be/y']);
    // What an app from before the history request answers, once per request.
    const refusal = {
      id: null,
      ok: false,
      error: {
        code: 'invalid_request',
        message: 'Ritsu did not understand that request (unknown variant `history`).',
      },
    };
    listeners.message[0]?.(refusal);
    await expect(first).rejects.toMatchObject({ code: 'unsupported' });
    // The second refusal is not taken for trouble either.
    listeners.message[0]?.(refusal);
    await expect(second).rejects.toMatchObject({ code: 'unsupported' });
    expect(disconnects).toEqual([]);
    reply(2, { version: '0.1.0', accent: null, dev: false });
    await expect(ping).resolves.toMatchObject({ version: '0.1.0' });
    connection.close();
  });

  it('does not take a refusal under no id for trouble when nothing optional waits', async () => {
    const { connection, disconnects } = await connect();
    const ping = connection.ping();
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: { code: 'invalid_request', message: 'Ritsu did not understand that request.' },
    });
    expect(disconnects).toEqual([]);
    // The connection is as good as before.
    reply(1, { version: '0.1.0', accent: null, dev: false });
    await expect(ping).resolves.toMatchObject({ version: '0.1.0' });
    connection.close();
  });

  it('hands job events to the listener', async () => {
    const { connection, events } = await connect();
    listeners.message[0]?.({ event: 'jobs', data: [job({ status: 'downloading', progress: 0.5 })] });
    listeners.message[0]?.({ event: 'engine', data: [] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject([{ id: 1, status: 'downloading' }]);
    connection.close();
  });

  it("reports an unsolicited failure from the host itself", async () => {
    const { connection, disconnects } = await connect();
    listeners.message[0]?.({
      id: null,
      ok: false,
      error: { code: 'unavailable', message: 'Ritsu is not running and could not be started.' },
    });
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({ code: 'unavailable' });
    connection.close();
  });

  it('rejects pending requests when the port breaks off, saying why', async () => {
    const { connection, disconnects } = await connect();
    const request = connection.ping();
    lastError = { message: 'Specified native messaging host not found.' };
    listeners.disconnect[0]?.();
    const expected = {
      code: 'host_unreachable',
      message: expect.stringContaining('pmjjiiomgboaakoalafabipmcolapjjb'),
    };
    await expect(request).rejects.toMatchObject(expected);
    expect(disconnects).toEqual([expect.objectContaining(expected)]);
  });

  it('throws at once when no host is registered', async () => {
    stub.runtime.connectNative = () => {
      throw new Error('Specified native messaging host not found.');
    };
    const { RitsuConnection } = await import('../src/shared/native');
    expect(() => RitsuConnection.open(() => undefined, () => undefined)).toThrow(
      expect.objectContaining({ code: 'host_unreachable' }),
    );
  });

  it('refuses requests after it was closed', async () => {
    const { connection } = await connect();
    connection.close();
    await expect(connection.ping()).rejects.toMatchObject({ code: 'host_unreachable' });
    expect(fakePort.disconnect).toHaveBeenCalledTimes(1);
  });
});

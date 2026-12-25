import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, PlaylistInfo, ProbeResult } from '@ritsu/protocol';
import type { MenuClick, Port } from '../src/shared/browser';

/**
 * The background script as the browser runs it: it takes the menu's listener
 * as it loads, and opens the app's port when a link is sent. Both stand in
 * here, so that a click goes through the whole of it, and what reached the app
 * is read off the port. The modules are loaded after the stand-in is in
 * place, as each looks for the browser as it loads.
 */
const app = { listeners: [] as Array<(message: unknown) => void>, posted: [] as Message[] };
const badges: string[] = [];
let onMenuClick: (info: MenuClick) => void = () => undefined;
const port: Port = {
  postMessage: (message) => app.posted.push(structuredClone(message) as Message),
  disconnect: vi.fn(),
  onMessage: { addListener: (listener) => app.listeners.push(listener) },
  onDisconnect: { addListener: () => undefined },
};

type Message = { id: number; type: string } & Record<string, unknown>;

vi.stubGlobal('browser', undefined);
vi.stubGlobal('chrome', {
  runtime: {
    id: 'pmjjiiomgboaakoalafabipmcolapjjb',
    connectNative: () => port,
    onInstalled: { addListener: () => undefined },
  },
  contextMenus: {
    create: vi.fn(),
    onClicked: {
      addListener: (listener: (info: MenuClick) => void) => {
        onMenuClick = listener;
      },
    },
  },
  action: {
    setBadgeText: vi.fn(async ({ text }: { text: string }) => {
      badges.push(text);
    }),
  },
});
const { reviewItems, reviewOf } = await import('../src/popup/page');
await import('../src/background/index');

const cityPorts = 'https://soundcloud.com/forss/city-ports';

/** A download as the app describes one when it has been queued. */
const queued: Job = {
  id: 1,
  url: cityPorts,
  videoId: '',
  title: 'Forss - City Ports',
  track: { title: 'City Ports', artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: 1, year: 2003, genre: 'Electronic' },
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
  durationSec: 142,
  createdAt: 1790000000,
  updatedAt: 1790000000,
  finishedAt: null,
};

/** What the app answers each kind of request with. */
const answers: Record<string, unknown> = {
  ping: { version: '0.1.11', accent: null, dev: false, sites: ['youtube', 'soundcloud'] },
  enqueue: [queued],
};

/**
 * Clicks the menu on a link and answers the app's side of what follows, until
 * the badge has said how it went.
 */
async function clickOn(link: string, said: Record<string, unknown> = {}) {
  app.posted = [];
  app.listeners = [];
  badges.length = 0;
  onMenuClick({ menuItemId: 'ritsu-download-link', linkUrl: link });
  const through = () => badges.includes('✓') || badges.includes('!');
  const unanswered = () => app.posted.find((message) => !answered.has(message.id));
  const answered = new Set<number>();
  // The port's listener is registered as the connection opens.
  await vi.waitFor(() => expect(app.listeners.length === 1 || through()).toBe(true));
  while (!through()) {
    const next = unanswered();
    if (next) {
      answered.add(next.id);
      const data = next.type in said ? said[next.type] : answers[next.type];
      app.listeners.at(-1)?.({ id: next.id, ok: true, data: structuredClone(data) });
    }
    // What follows an answer is posted a moment after it; the badge says when nothing more will be.
    await vi.waitFor(() => {
      if (!unanswered() && !through()) {
        throw new Error('nothing yet');
      }
    });
  }
  vi.runAllTimers();
}

const sent = (type: string) => app.posted.find((message) => message.type === type);
const types = () => app.posted.map((message) => message.type);

/** A set as the app lists one: one track that can be had. */
const soulhack: PlaylistInfo = {
  url: 'https://soundcloud.com/forss/sets/soulhack',
  title: 'Soulhack',
  count: 1,
  truncated: false,
  albumType: 'album',
  entries: [{ url: cityPorts, title: 'Forss - City Ports', channel: 'Forss', durationSec: 142 }],
};
/** A short link, which says nothing of what it leads to until it is followed. */
const short = 'https://on.soundcloud.com/qdzBWHKcafdYwHWW7';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the menu on a link', () => {
  it('sends a YouTube link as it is, as one without tags, asking nothing first', async () => {
    await clickOn('https://youtu.be/dQw4w9WgXcQ');
    expect(types()).toEqual(['enqueue']);
    expect(sent('enqueue')).toMatchObject({ items: [{ url: 'https://youtu.be/dQw4w9WgXcQ', track: null }] });
    // A track is no batch, so nothing is said of a name.
    expect(sent('enqueue')).not.toHaveProperty('batchTitle');
    expect(badges.at(-1)).toBe('');
    expect(badges).toContain('✓');
  });

  it('asks a SoundCloud link of the app only after it said it knows the site', async () => {
    await clickOn(cityPorts);
    expect(types()).toEqual(['ping', 'enqueue']);
    expect(sent('enqueue')).toMatchObject({ items: [{ url: cityPorts, track: null }] });
    expect(sent('enqueue')).not.toHaveProperty('batchTitle');
    expect(badges).toContain('✓');
  });

  it('sends nothing of SoundCloud to an app from before it', async () => {
    // Such an app would read the link as it reads any other site's, and keep
    // 30 seconds of the track for the whole of it. Said in the log the
    // background page keeps, as a badge cannot say why.
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await clickOn(cityPorts, { ping: { version: '0.1.10', accent: null, dev: false } });
      expect(types()).toEqual(['ping']);
      expect(badges).toContain('!');
      expect(badges).not.toContain('✓');
      expect(said).toHaveBeenCalledWith('Ritsu could not take the link', expect.objectContaining({ message: 'This Ritsu is too old for SoundCloud. Update it.' }));
    } finally {
      said.mockRestore();
    }
  });

  it('sends a set as its tracks, one by one, as a review would suggest their tags, under the set’s name', async () => {
    await clickOn(soulhack.url, { probe: { kind: 'playlist', ...soulhack } });
    expect(types()).toEqual(['ping', 'probe', 'enqueue']);
    expect(sent('probe')).toMatchObject({ url: soulhack.url });
    // A list is never sent as one link: one job is one track. They are one
    // batch in the app's queue, as from a review: the name is what says so.
    expect(sent('enqueue')).toMatchObject({ items: reviewItems(reviewOf(soulhack, [])), batchTitle: 'Soulhack' });
  });

  it('looks a short link up first, and sends the track by the address the app keeps for it', async () => {
    const track: ProbeResult = {
      kind: 'track',
      url: cityPorts,
      videoId: '',
      title: 'City Ports',
      track: queued.track,
      durationSec: 142,
      thumbnail: null,
      channel: null,
      playlist: null,
    };
    await clickOn(short, { probe: track });
    expect(types()).toEqual(['ping', 'probe', 'enqueue']);
    expect(sent('enqueue')).toMatchObject({ items: [{ url: cityPorts, track: null }] });
    expect(sent('enqueue')).not.toHaveProperty('batchTitle');
  });

  it('sends the set a short link leads to as its tracks, under the set’s name', async () => {
    await clickOn(short, { probe: { kind: 'playlist', ...soulhack } });
    expect(types()).toEqual(['ping', 'probe', 'enqueue']);
    expect(sent('probe')).toMatchObject({ url: short });
    expect(sent('enqueue')).toMatchObject({ items: reviewItems(reviewOf(soulhack, [])), batchTitle: 'Soulhack' });
  });
});

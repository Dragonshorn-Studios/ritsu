import { describe, expect, it } from 'vitest';

import {
  availableEntries,
  trackMetaSchema,
  trackName,
  type AlbumRelease,
  type Job,
  type PlaylistInfo,
  type ProbeResult,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';

import {
  after,
  againOf,
  downloadsOf,
  editOf,
  formItems,
  historyOf,
  justVideo,
  menuDownload,
  openPage,
  reviewDownload,
  reviewItems,
  reviewOf,
  settledView,
  singleAlbum,
  tagsOf,
  thumbnailsAgain,
  videoOf,
  withAlbum,
  withMatch,
  withMatchedOnly,
  type Form,
  type PageSource,
  type PageState,
  type PageStep,
  type Playlist,
  type PlaylistProbe,
  type TrackProbe,
} from '../src/popup/page';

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

/** A playlist entry as one sent without tags to check. */
const untagged: TrackMeta = { title: '', artist: '', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' };

describe('a single', () => {
  it('is filed under its title, without touching the tags it was given', () => {
    const track = job({}).track;
    const tags = tagsOf(track, true);
    expect(tags.album).toBe('Never Gonna Give You Up (Single)');
    expect(track.album).toBe('');
    expect(tagsOf(track, false)).toBe(track);
    expect(singleAlbum('  Song  ')).toBe('Song (Single)');
  });

  it('stays within the album length the app accepts', () => {
    const fits = 'x'.repeat(491);
    expect(singleAlbum(fits)).toBe(`${fits} (Single)`);
    for (const title of ['x'.repeat(492), 'x'.repeat(500), '𝄞'.repeat(400)]) {
      const track = tagsOf({ ...job({}).track, title }, true);
      expect(track.album.length).toBeLessThanOrEqual(500);
      expect(track.album.endsWith(' (Single)')).toBe(true);
      // Whole characters only: no half of one is left where the title gave way.
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(track.album)).toBe(false);
      expect(trackMetaSchema.safeParse(track).success).toBe(true);
    }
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
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', title: 'A', channel: null, durationSec: null, track: untagged },
      { url: 'https://www.youtube.com/watch?v=abc123DEF-_', title: 'B', channel: null, durationSec: null, track: untagged },
      { url: 'https://example.com/other', title: 'C', channel: null, durationSec: null, track: untagged },
    ];
    const downloads = downloadsOf(
      entries,
      [job({}), job({ id: 3, url: 'https://example.com/other', videoId: '' })],
    );
    expect([...downloads.keys()]).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', 'https://example.com/other']);

    const running = job({ id: 4, url: 'https://youtu.be/dQw4w9WgXcQ', status: 'queued', progress: 0 });
    expect(downloadsOf(entries, [job({}), running]).get(entries[0]!.url)?.id).toBe(4);
  });

  it('knows a SoundCloud track by the one spelling of its address, whatever else its link says', () => {
    const entries = [
      { url: 'https://soundcloud.com/forss/flickermood?in=forss/sets/soulhack', title: 'A', channel: null, durationSec: null, track: untagged },
      { url: 'https://soundcloud.com/forss/journey-man', title: 'B', channel: null, durationSec: null, track: untagged },
    ];
    const saved = job({ id: 5, url: 'https://m.soundcloud.com/forss/flickermood/?utm_source=clipboard', videoId: '293' });
    expect([...downloadsOf(entries, [saved]).keys()]).toEqual([entries[0]!.url]);
    // Its number is no id to go by: another track of the same uploader is not it.
    expect([...downloadsOf(entries, [job({ id: 6, url: 'https://soundcloud.com/forss/some-other-track', videoId: '293' })]).keys()]).toEqual([]);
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

  it('keeps what the app said about the song being a cover', () => {
    const cover = { originalArtist: 'The Beatles' };
    expect(videoOf(job({ cover })).cover).toEqual(cover);
    // And says nothing when the app said nothing.
    expect(videoOf(job({})).cover).toBeUndefined();
    expect(videoOf(job({ cover: null })).cover).toBeNull();
  });
});

describe('a video already in the library', () => {
  const saved = job({ thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg' });

  it('downloads again with the tags it was saved with', () => {
    expect(againOf(saved)).toEqual([
      {
        url: saved.url,
        track: saved.track,
        title: saved.title,
        thumbnail: saved.thumbnail,
        durationSec: 213,
      },
    ]);
  });

  it('downloads again with the cover it was marked as', () => {
    const marked = job({ cover: { originalArtist: 'The Beatles' } });
    expect(againOf(marked)).toMatchObject([{ cover: { isCover: true, originalArtist: 'The Beatles' } }]);
    // Said to be a cover, but with nobody named.
    expect(againOf(job({ cover: { originalArtist: null } }))).toMatchObject([
      { cover: { isCover: true, originalArtist: '' } },
    ]);
    // Nothing said: left to the titles, with no `cover` key sent at all.
    const plain = againOf(job({}))[0];
    expect(plain?.cover).toBeUndefined();
    expect(plain && 'cover' in plain).toBe(false);
  });

  it('opens a form that starts from those tags and goes back to where it came from', () => {
    const form = editOf(saved);
    expect(form).toMatchObject({
      kind: 'form',
      track: saved.track,
      single: false,
      cover: { isCover: false, originalArtist: '' },
      checking: false,
      back: { kind: 'saved', job: saved },
    });
    expect(form.kind === 'form' && form.probe).toMatchObject({ kind: 'track', url: saved.url, title: saved.title });
  });

  it('opens that form with the cover hint still on it, as the controls start out', () => {
    const form = editOf(job({ cover: { originalArtist: 'The Beatles' } }));
    expect(form.kind === 'form' && form.probe.cover).toEqual({ originalArtist: 'The Beatles' });
    expect(form.cover).toEqual({ isCover: true, originalArtist: 'The Beatles' });
  });
});

const watch = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const track = (id = 'dQw4w9WgXcQ'): TrackProbe => ({
  kind: 'track',
  url: `https://www.youtube.com/watch?v=${id}`,
  videoId: id,
  title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
  track: job({}).track,
  durationSec: 213,
  thumbnail: null,
  channel: 'Rick Astley',
});
const playlist: PlaylistProbe = {
  kind: 'playlist',
  url: 'https://www.youtube.com/playlist?list=PL1',
  title: 'An album',
  count: 2,
  truncated: false,
  entries: [
    { url: watch, title: 'First', channel: null, durationSec: null, track: untagged },
    { url: 'https://youtu.be/abc123DEF-_', title: 'Second', channel: null, durationSec: null, track: untagged },
  ],
};

/** A SoundCloud track as the app describes one: named by its own address, with its artwork for a picture. */
const flickermood: TrackProbe = {
  kind: 'track',
  url: 'https://soundcloud.com/forss/flickermood',
  videoId: '293',
  title: 'Flickermood',
  track: { title: 'Flickermood', artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: 1, year: 2003, genre: 'Electronic' },
  durationSec: 260,
  thumbnail: 'https://i1.sndcdn.com/artworks-0000-original.jpg',
  channel: 'Forss',
};
/** What Share copies: a short link, which only SoundCloud can spell out. */
const short = 'https://on.soundcloud.com/qdzBWHKcafdYwHWW7';
const previewReason =
  'SoundCloud offers only a 30-second preview of this track: hearing it whole needs SoundCloud Go+.';
const unreadableReason =
  'SoundCloud would not say what this track is: it may need Go+, be hidden, or be asked for too often.';
/** A set as the app lists one: two tracks that can be had, one it offers only a preview of, one it would not speak of. */
const soulhack: PlaylistProbe = {
  kind: 'playlist',
  url: 'https://soundcloud.com/forss/sets/soulhack',
  title: 'Soulhack',
  count: 4,
  truncated: false,
  albumType: 'album',
  entries: [
    { url: flickermood.url, title: 'Flickermood', channel: 'Forss', durationSec: 260, track: flickermood.track, thumbnail: flickermood.thumbnail },
    {
      url: 'https://soundcloud.com/forss/second',
      title: 'Second',
      channel: 'Forss',
      durationSec: 200,
      track: { ...flickermood.track, title: 'Second', trackNumber: 2 },
      thumbnail: null,
    },
    {
      url: 'https://soundcloud.com/forss/third',
      title: 'Third',
      channel: 'Forss',
      durationSec: 30,
      track: { ...flickermood.track, title: 'Third', trackNumber: 3 },
      unavailableReason: previewReason,
    },
    { url: '', title: '', channel: null, durationSec: null, track: untagged, unavailableReason: unreadableReason },
  ],
};

/** What the popup may ask, with answers set by the test and a record of what it was asked. */
function fake(answers: { kept?: ProbeResult | null; history?: Job[]; probe?: ProbeResult }) {
  const asked: string[] = [];
  const source: PageSource = {
    kept: async (link) => {
      asked.push(`kept ${link}`);
      return answers.kept ?? null;
    },
    history: async (urls) => {
      asked.push(`history ${urls.join(', ')}`);
      // As the app answers: only the jobs about the links asked for.
      return (answers.history ?? []).filter((job) => urls.includes(job.url));
    },
    probe: async (link) => {
      asked.push(`probe ${link}`);
      if (!answers.probe) {
        throw new Error('looked up afresh');
      }
      return answers.probe;
    },
  };
  return { source, asked };
}

async function show(link: string, source: PageSource, options: { again?: boolean } = {}) {
  const steps: PageStep[] = [];
  for await (const step of openPage(link, source, options)) {
    steps.push(step);
  }
  return steps;
}

describe('openPage', () => {
  it('looks up a page never seen before, after asking what the app has for it', async () => {
    const { source, asked } = fake({ probe: track() });
    expect(await show(watch, source)).toEqual([{ step: 'looking' }, { step: 'form', probe: track() }]);
    expect(asked).toEqual([`kept ${watch}`, `history ${watch}`, `probe ${watch}`]);
  });

  it('shows a page seen before at once, without looking it up again', async () => {
    const { source, asked } = fake({ kept: track(), probe: track() });
    expect(await show(watch, source)).toEqual([{ step: 'kept', probe: track() }, { step: 'form', probe: track() }]);
    expect(asked).toEqual([`kept ${watch}`, `history ${watch}`]);
  });

  it('needs no lookup for a video the app is downloading or has in the library', async () => {
    const downloading = job({ id: 2, url: watch, status: 'downloading', progress: 0.4 });
    expect(await show(watch, fake({ history: [downloading] }).source)).toEqual([
      { step: 'looking' },
      { step: 'settled', view: { kind: 'working', jobs: [downloading] } },
    ]);

    const saved = job({ url: watch });
    expect(await show(watch, fake({ kept: track(), history: [saved] }).source)).toEqual([
      { step: 'kept', probe: track() },
      { step: 'settled', view: { kind: 'saved', job: saved } },
    ]);
  });

  it('asks about the entries of a playlist', async () => {
    const first = job({ id: 3, url: watch, status: 'done' });
    const { source, asked } = fake({ probe: playlist, history: [first] });
    expect(await show(playlist.url, source)).toEqual([{ step: 'looking' }, { step: 'playlist', probe: playlist, known: [first] }]);
    expect(asked).toEqual([
      `kept ${playlist.url}`,
      `history ${playlist.url}`,
      `probe ${playlist.url}`,
      `history ${watch}, https://youtu.be/abc123DEF-_`,
    ]);
  });

  it('asks again what a video is when told to, skipping what was kept', async () => {
    const { source, asked } = fake({ kept: track(), probe: track('abc123DEF-_') });
    expect(await show(watch, source, { again: true })).toEqual([
      { step: 'looking' },
      { step: 'form', probe: track('abc123DEF-_') },
    ]);
    expect(asked).toEqual([`history ${watch}`, `probe ${watch}`]);
  });

  it('leaves a failed lookup to the caller to show', async () => {
    await expect(show(watch, fake({}).source)).rejects.toThrow('looked up afresh');
  });

  it('asks again by a short link’s own address once the app has said which track it is', async () => {
    // The app could not have known which track the short link named, so what
    // it has for that address was never asked for.
    const { source, asked } = fake({ probe: flickermood });
    expect(await show(short, source)).toEqual([{ step: 'looking' }, { step: 'form', probe: flickermood }]);
    expect(asked).toEqual([`kept ${short}`, `history ${short}`, `probe ${short}`, `history ${flickermood.url}`]);

    const saved = job({ id: 5, url: flickermood.url, videoId: '293' });
    expect(await show(short, fake({ probe: flickermood, history: [saved] }).source)).toEqual([
      { step: 'looking' },
      { step: 'settled', view: { kind: 'saved', job: saved } },
    ]);
  });

  it('asks nothing more for a track whose link already says which track it is', async () => {
    const link = `${flickermood.url}?in=forss/sets/soulhack&utm_source=clipboard`;
    // Not even for the set the link names beside the track: reading one costs
    // three requests of SoundCloud for each of the set's tracks, so it is read
    // when asked for, by the address the answer names.
    const { source, asked } = fake({ probe: { ...flickermood, playlist: null, setBeside: soulhack.url } });
    const steps = await show(link, source);
    expect(asked).toEqual([`kept ${link}`, `history ${link}`, `probe ${link}`]);
    // On the track, as a form: the set is only named beside it.
    expect(steps.at(-1)).toMatchObject({
      step: 'form',
      probe: { url: flickermood.url, setBeside: soulhack.url },
    });
    // Asked for by that address, the set is read as any set is.
    const set = fake({ probe: soulhack });
    await show(soulhack.url, set.source);
    expect(set.asked).toEqual([`kept ${soulhack.url}`, `history ${soulhack.url}`, `probe ${soulhack.url}`, `history ${flickermood.url}, https://soundcloud.com/forss/second`]);
  });

  it('asks about the tracks of a set that can be had, and about no other', async () => {
    const { source, asked } = fake({ probe: soulhack });
    expect(await show(soulhack.url, source)).toEqual([{ step: 'looking' }, { step: 'playlist', probe: soulhack, known: [] }]);
    expect(asked).toEqual([
      `kept ${soulhack.url}`,
      `history ${soulhack.url}`,
      `probe ${soulhack.url}`,
      `history ${flickermood.url}, https://soundcloud.com/forss/second`,
    ]);
    // A listing in which nothing can be had is no question at all.
    const none = fake({});
    expect(await historyOf(none.source, { ...soulhack, entries: soulhack.entries.filter((entry) => entry.unavailableReason) })).toEqual([]);
    expect(none.asked).toEqual([]);
  });
});

describe('after', () => {
  it('shows a kept answer as a form whose button waits for the app', () => {
    const state: PageState = after({ step: 'kept', probe: track() }, { kind: 'loading', message: '' });
    expect(state).toMatchObject({ kind: 'form', checking: true, back: { kind: 'paste' } });
  });

  it('keeps what was typed into that form once the app has nothing to say', () => {
    const typed: PageState = {
      kind: 'form',
      probe: track(),
      track: { ...job({}).track, title: 'Typed meanwhile' },
      single: true,
      cover: { isCover: true, originalArtist: 'The Beatles' },
      checking: true,
      back: { kind: 'paste' },
    };
    expect(after({ step: 'form', probe: track() }, typed)).toEqual({ ...typed, checking: false });
    // A fresh answer replaces whatever was on screen, cover controls included.
    expect(after({ step: 'form', probe: track('abc123DEF-_') }, typed)).toMatchObject({
      kind: 'form',
      checking: false,
      track: job({}).track,
      single: false,
      cover: { isCover: false, originalArtist: '' },
    });
  });

  it('shows a lookup in progress, and what the app already has', () => {
    const saved = job({});
    expect(after({ step: 'looking' }, { kind: 'paste' })).toEqual({
      kind: 'loading',
      message: 'Looking up the link…',
    });
    expect(after({ step: 'settled', view: { kind: 'saved', job: saved } }, { kind: 'paste' })).toEqual({
      kind: 'saved',
      job: saved,
    });
  });

  it('starts the cover controls from what the titles say', () => {
    const named: TrackProbe = { ...track(), cover: { originalArtist: 'The Beatles' } };
    expect(after({ step: 'kept', probe: named }, { kind: 'loading', message: '' })).toMatchObject({
      cover: { isCover: true, originalArtist: 'The Beatles' },
    });
    // A cover whose title names nobody, and no cover at all.
    const unnamed: TrackProbe = { ...track(), cover: { originalArtist: null } };
    expect(after({ step: 'form', probe: unnamed }, { kind: 'paste' })).toMatchObject({
      cover: { isCover: true, originalArtist: '' },
    });
    expect(after({ step: 'form', probe: track() }, { kind: 'paste' })).toMatchObject({
      cover: { isCover: false, originalArtist: '' },
    });
  });

  it('fills a kept playlist with what the app has for its entries, keeping what was typed', () => {
    const kept = after({ step: 'kept', probe: playlist }, { kind: 'paste' });
    expect(kept).toMatchObject({ kind: 'playlist', known: [] });
    if (kept.kind !== 'playlist') throw new Error('not a playlist');
    // The user typed an album while the app was being asked.
    kept.batch.album = 'Typed album';
    const known = job({});
    const merged = after({ step: 'playlist', probe: playlist, known: [known] }, kept);
    expect(merged).toEqual({
      kind: 'playlist',
      probe: playlist,
      known: [known],
      batch: kept.batch,
    });
  });
});

describe('a video inside an album opens on the album', () => {
  const album: PlaylistInfo = {
    url: 'https://www.youtube.com/playlist?list=OLAK5uy_abc',
    title: 'Virtual Paradise',
    count: 1,
    truncated: false,
    entries: [{ url: watch, title: 'Here We Go', channel: null, durationSec: null, track: untagged }],
  };
  const withAlbum = (): TrackProbe => ({ ...track(), playlist: album });

  it('opens on the album, with the video a click away', async () => {
    const { source, asked } = fake({ probe: withAlbum() });
    const steps = await show(watch, source);
    expect(steps).toEqual([
      { step: 'looking' },
      {
        step: 'playlist',
        probe: expect.objectContaining({ kind: 'playlist', title: 'Virtual Paradise' }),
        known: [],
        video: withAlbum(),
      },
    ]);
    expect(asked).toEqual([`kept ${watch}`, `history ${watch}`, `probe ${watch}`, `history ${watch}`]);
  });

  it('is the view a kept answer opens on, too', () => {
    const state: PageState = after({ step: 'kept', probe: withAlbum() }, { kind: 'paste' });
    expect(state.kind).toBe('playlist');
    if (state.kind === 'playlist') {
      expect(state.video).toEqual(withAlbum());
      expect(state.batch.album).toBe('Virtual Paradise');
    }
  });
});

describe('justVideo and reviewItems', () => {
  const album: PlaylistInfo = {
    url: 'https://www.youtube.com/playlist?list=OLAK5uy_abc',
    title: 'Virtual Paradise',
    count: 1,
    truncated: false,
    entries: [{ url: watch, title: 'Here We Go', channel: null, durationSec: null, track: untagged }],
  };

  it('opens a form that goes back to the album', () => {
    const review = reviewOf(album, [], { ...track(), playlist: album });
    const form = justVideo(review);
    expect(form).not.toBeNull();
    if (form) {
      expect(form.kind).toBe('form');
      expect(form.back).toBe(review);
    }
    // An album opened on its own has no video to fall back to.
    expect(justVideo(reviewOf(album, []))).toBeNull();
  });

  it('opens a form for the one track a set link named, which goes back to the set', () => {
    const review = reviewOf(soulhack, [], { ...flickermood, playlist: soulhack });
    expect(justVideo(review)).toMatchObject({ kind: 'form', probe: { url: flickermood.url }, back: review });
  });

  it('sends exactly what was reviewed', () => {
    const review = reviewOf(album, []);
    review.batch.album = 'Virtual Paradise';
    review.batch.albumArtist = 'Alohaii';
    review.batch.year = 2023;
    const first = review.probe.entries[0]!;
    first.track = { ...untagged, title: 'Here We Go', artist: 'Alohaii, Kyoresu' };
    expect(reviewItems(review)).toEqual([
      {
        url: watch,
        track: {
          title: 'Here We Go',
          artist: 'Alohaii, Kyoresu',
          album: 'Virtual Paradise',
          albumArtist: 'Alohaii',
          trackNumber: 1,
          year: 2023,
          genre: '',
        },
        title: 'Here We Go',
        durationSec: null,
      },
    ]);
  });

  it('leaves out the tracks that cannot be had, numbering the rest from one and sending the artwork the listing knew', () => {
    const items = reviewItems(reviewOf(soulhack, []));
    expect(items.map((item) => item.url)).toEqual([flickermood.url, 'https://soundcloud.com/forss/second']);
    // The set is an album: its title is every track's album, and the set's uploader its artist.
    expect(items.map((item) => item.track)).toEqual([
      flickermood.track,
      { ...flickermood.track, title: 'Second', trackNumber: 2 },
    ]);
    expect(items[0]?.thumbnail).toBe(flickermood.thumbnail);
    // Nothing is said about a picture where the listing knew none.
    expect(items[1] && 'thumbnail' in items[1]).toBe(false);
  });

  it('downloads a review under the name of its list, so that the app keeps the tracks together', () => {
    const review = reviewOf(soulhack, []);
    expect(reviewDownload(review)).toEqual({ items: reviewItems(review), batchTitle: 'Soulhack' });
  });
});

describe('a release chosen for the album', () => {
  const release: AlbumRelease = {
    title: 'Soulhack',
    year: 2012,
    tracks: availableEntries(soulhack).map((entry) => ({ title: trackName(entry.title), artists: 'Forss', lengthSec: null })),
    albumArtists: 'Forss',
    genres: ['Downtempo'],
    cover: 'data:image/jpeg;base64,AAAA',
    coverUrl: 'https://coverartarchive.org/release/0b7dd4b2-3a1d-4f3e-8e2b-9c5d6a7f8e9d/front',
  };

  it('fills the review from the release, with its cover, and says how many of the tracks it holds', () => {
    const filled = withAlbum(reviewOf(soulhack, []), release);
    expect(filled.placed).toBe(2);
    expect(filled.review.batch).toEqual({ album: 'Soulhack', albumArtist: 'Forss', year: 2012, genre: 'Downtempo', numbered: false });
    // The tracks the release holds take its titles; a preview and an unreadable track keep theirs.
    const titles = filled.review.probe.entries.map((entry) => entry.track?.title);
    expect(titles.slice(0, 2)).toEqual(release.tracks.map((track) => track.title));
    expect(titles.slice(2)).toEqual(['Third', '']);
    expect(filled.review.release).toEqual({
      cover: { preview: release.cover, url: release.coverUrl },
      matchedOnly: false,
      placed: { on: 2, of: 2 },
    });
    // Every track that can be had carries the cover, for its file, and the list still goes under its name.
    const items = reviewDownload(filled.review);
    expect(items.batchTitle).toBe('Soulhack');
    expect(items.items.map((item) => item.coverUrl)).toEqual([release.coverUrl, release.coverUrl]);
  });

  it('takes the cover off again at a word, and nothing else with it', () => {
    const filled = withMatchedOnly(withAlbum(reviewOf(soulhack, []), release).review, true);
    const again = thumbnailsAgain(filled);
    expect(again.release).toEqual({ cover: null, matchedOnly: true, placed: { on: 2, of: 2 } });
    expect(reviewItems(again).some((item) => 'coverUrl' in item)).toBe(false);
    expect(again.batch).toEqual(filled.batch);
    expect(again.probe.entries.map((entry) => entry.track)).toEqual(filled.probe.entries.map((entry) => entry.track));
    expect(again.known).toEqual(filled.known);
  });

  it('brings no cover when the release has none, and sends none', () => {
    const filled = withAlbum(reviewOf(soulhack, []), { ...release, cover: null, coverUrl: null });
    expect(filled.review.release).toEqual({ cover: null, matchedOnly: false, placed: { on: 2, of: 2 } });
    expect(reviewItems(filled.review).some((item) => 'coverUrl' in item)).toBe(false);
    // A cover to show and nowhere to fetch the whole of it from is no cover for a file.
    const shown = withAlbum(reviewOf(soulhack, []), { ...release, coverUrl: null }).review;
    expect(shown.release).toEqual({ cover: null, matchedOnly: false, placed: { on: 2, of: 2 } });
    expect(reviewItems(shown).some((item) => 'coverUrl' in item)).toBe(false);
  });

  it('skips unmatched tracks when asked, toggles back off, keeps skipping across another release, and still opens an unmatched video on its own', () => {
    const partial: AlbumRelease = { ...release, tracks: [release.tracks[0]!] };
    const initial = reviewOf(soulhack, [], { ...flickermood, playlist: soulhack });
    // Turning skipping on before any release does nothing.
    expect(withMatchedOnly(initial, true)).toBe(initial);

    // Release places Flickermood, leaves Second unmatched (and the 2 unavailable tracks uncounted in `of`).
    const first = withAlbum(initial, partial).review;
    expect(first.release).toEqual({
      cover: { preview: release.cover, url: release.coverUrl },
      matchedOnly: false,
      placed: { on: 1, of: 2 },
    });
    expect(reviewItems(first).map((item) => item.url)).toEqual([flickermood.url, 'https://soundcloud.com/forss/second']);

    // Turning skipping on leaves only Flickermood in the download, without mutating `first`.
    const skipping = withMatchedOnly(first, true);
    expect(skipping).not.toBe(first);
    expect(first.release?.matchedOnly).toBe(false);
    expect(reviewDownload(skipping).items.map((item) => item.url)).toEqual([flickermood.url]);
    expect(reviewItems(thumbnailsAgain(skipping)).map((item) => item.url)).toEqual([flickermood.url]);

    // Turning skipping back off restores both available tracks without mutating `skipping`.
    const restored = withMatchedOnly(skipping, false);
    expect(restored).not.toBe(skipping);
    expect(skipping.release?.matchedOnly).toBe(true);
    expect(reviewItems(restored).map((item) => item.url)).toEqual([flickermood.url, 'https://soundcloud.com/forss/second']);

    // A second release that holds neither track leaves both the marks and skipping untouched, and reports placed: 0 with the available count so the lookup reports NONE_ON_RELEASE rather than reusing the previous release's count.
    const unrelated: AlbumRelease = { ...release, tracks: [{ title: 'Nowhere Near', artists: 'Forss', lengthSec: null }] };
    expect(withAlbum(skipping, unrelated)).toEqual({ review: skipping, placed: 0, of: 2 });

    // A second release that places Second instead updates which tracks are skipped while keeping skipping on.
    const second = withAlbum(skipping, { ...release, tracks: [release.tracks[1]!] }).review;
    expect(second.release).toEqual({
      cover: { preview: release.cover, url: release.coverUrl },
      matchedOnly: true,
      placed: { on: 1, of: 2 },
    });
    expect(reviewItems(second).map((item) => item.url)).toEqual(['https://soundcloud.com/forss/second']);

    // Turning "Number the tracks in order" back on numbers only the tracks that will be downloaded, even when the unmatched entry stands first.
    const unmatchedFirst: Playlist = {
      ...skipping,
      probe: {
        ...skipping.probe,
        entries: [skipping.probe.entries[1]!, skipping.probe.entries[0]!],
      },
      batch: { ...skipping.batch, numbered: true },
    };
    expect(reviewItems(unmatchedFirst).map((item) => item.track?.trackNumber)).toEqual([1]);

    // Opening the one video explicitly still works even when it was unmatched (Second), keeping the release's tags and matching the review's numbering.
    const secondVideo = { ...flickermood, url: 'https://soundcloud.com/forss/second', videoId: '294', title: 'Second', track: { ...flickermood.track, title: 'Second', trackNumber: 2 } };
    const skippingSecond = withAlbum(reviewOf(soulhack, [], { ...secondVideo, playlist: soulhack }), partial).review;
    const form = justVideo(withMatchedOnly(skippingSecond, true));
    expect(form).toMatchObject({
      kind: 'form',
      probe: { url: secondVideo.url },
      track: { title: 'Second', album: 'Soulhack', albumArtist: 'Forss', year: 2012, genre: 'Downtempo' },
    });
    // With skipping and sequential numbering both on, a matched track after an unmatched one gets the same trackNumber as the album download (1, not 2).
    const renumberedUnmatchedFirst = justVideo({ ...unmatchedFirst, video: flickermood });
    expect(renumberedUnmatchedFirst?.track?.trackNumber).toBe(1);
    const renumberedSecond = justVideo({
      ...withMatchedOnly(skippingSecond, true),
      batch: { ...skippingSecond.batch, numbered: true },
    });
    expect(renumberedSecond?.track?.trackNumber).toBeNull();
    // A video not present in the review falls back to its own track and no album cover.
    const missingVideo = { ...flickermood, url: 'https://soundcloud.com/forss/elsewhere', videoId: '999' };
    expect(justVideo(withAlbum(reviewOf(soulhack, [], { ...missingVideo, playlist: soulhack }), partial).review)).toMatchObject({
      track: missingVideo.track,
    });
  });

  it('leaves the review as it was when the release holds none of its tracks', () => {
    const review = reviewOf(soulhack, []);
    review.batch.album = 'Typed anyway';
    const other: AlbumRelease = { ...release, title: 'Another Album', tracks: [{ title: 'Nowhere Near', artists: 'Forss', lengthSec: null }] };
    expect(withAlbum(review, other)).toEqual({ review, placed: 0, of: 2 });
    expect(review).not.toHaveProperty('release');
    expect(review.batch.numbered).toBe(true);
  });

  it('opens the one video of the link as the review has it, once a release filled it', () => {
    const video = { ...flickermood, playlist: soulhack };
    // Until then the video is opened as the app described it on its own.
    const before = justVideo(reviewOf(soulhack, [], video));
    expect(before).toMatchObject({ track: flickermood.track });
    expect(before).not.toHaveProperty('albumCover');
    const filled = withAlbum(reviewOf(soulhack, [], video), release).review;
    expect(justVideo(filled)).toMatchObject({
      track: { title: 'Flickermood', artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: 1, year: 2012, genre: 'Downtempo' },
      albumCover: { preview: release.cover, url: release.coverUrl },
    });
    // With the cover gone back to the thumbnails the form gets none of it; the release's tags it keeps.
    const again = justVideo(thumbnailsAgain(filled));
    expect(again).toMatchObject({ track: { album: 'Soulhack', year: 2012, trackNumber: 1 } });
    expect(again).not.toHaveProperty('albumCover');
    // A video that cannot be had took no cover in the review, and takes none to its form.
    const preview = { ...flickermood, url: 'https://soundcloud.com/forss/third', videoId: '295', title: 'Third', track: { ...flickermood.track, title: 'Third', trackNumber: 3 } };
    const held = justVideo(withAlbum(reviewOf(soulhack, [], preview), release).review);
    expect(held).toMatchObject({ track: { title: 'Third', album: 'Soulhack', trackNumber: 3 } });
    expect(held).not.toHaveProperty('albumCover');
  });
});

describe('menuDownload', () => {
  it('sends a track as it is, as one without tags, and asks nothing', async () => {
    const { source, asked } = fake({});
    for (const link of [
      flickermood.url,
      `${flickermood.url}?in=forss/sets/soulhack`,
      'https://on.soundcloud.com/',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=OLAK5uy_abc',
      'https://youtu.be/dQw4w9WgXcQ',
    ]) {
      // A track is no batch, so nothing is said of a name.
      expect(await menuDownload(source, link), link).toEqual({ items: [{ url: link, track: null }] });
    }
    expect(asked).toEqual([]);
  });

  it('looks a short link up first, as it may lead to a set: a track goes by its own address, and a set as its tracks under its name', async () => {
    const short = 'https://on.soundcloud.com/qdzBWHKcafdYwHWW7';
    // Sent as it was, the app would queue it under the short link and know
    // the track's own address only once the download began: asked for again
    // meanwhile, nothing would be found waiting, and it would be downloaded
    // twice.
    const track = fake({ probe: flickermood });
    expect(await menuDownload(track.source, short)).toEqual({ items: [{ url: flickermood.url, track: null }] });
    expect(track.asked).toEqual([`probe ${short}`]);
    // A set is one batch, as from a review: sent under its own name.
    const set = fake({ probe: soulhack });
    expect(await menuDownload(set.source, short)).toEqual(reviewDownload(reviewOf(soulhack, [])));
    expect(set.asked).toEqual([`probe ${short}`]);
  });

  it('sends a set as its tracks that can be had, tagged as a review would suggest them and under the set’s name', async () => {
    // A list is never sent as one link: one job is one track.
    const { source, asked } = fake({ probe: soulhack });
    expect(await menuDownload(source, soulhack.url)).toEqual(reviewDownload(reviewOf(soulhack, [])));
    expect(asked).toEqual([`probe ${soulhack.url}`]);
    const youtubeList = 'https://www.youtube.com/playlist?list=PLrAXtm';
    expect(await menuDownload(source, youtubeList)).toEqual(reviewDownload(reviewOf(soulhack, [])));
    expect(asked.at(-1)).toBe(`probe ${youtubeList}`);
  });

  it('sends the track a link to a list turned out to lead to, at its own address', async () => {
    const { source } = fake({ probe: { ...flickermood, playlist: null } });
    expect(await menuDownload(source, 'https://soundcloud.com/discover/sets/charts-top:all-music:de')).toEqual({
      items: [{ url: flickermood.url, track: null }],
    });
  });
});

describe('a match from MusicBrainz', () => {
  /** A video of the song as a form has it: title and artist from the video, a single until the album is known. */
  const form: Form = {
    kind: 'form',
    probe: { ...track('abc123DEF-_'), durationSec: 205, thumbnail: 'https://i.ytimg.com/vi/abc123DEF-_/maxresdefault.jpg' },
    track: { title: 'Numb/Encore', artist: 'Linkin Park; Jay-Z', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' },
    single: true,
    cover: { isCover: false, originalArtist: '' },
    checking: false,
    back: { kind: 'paste' },
  };
  const match: TrackMatch = {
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
  const coverUrl = 'https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front';
  const details: ReleaseDetails = {
    albumArtists: 'Jay-Z; Linkin Park',
    genres: ['Nu metal', 'Rock'],
    cover: 'data:image/jpeg;base64,/9j/',
    coverUrl,
  };

  it('fills the tags from itself and its album, and the track is a single no longer', () => {
    const filled = withMatch(form, match, details);
    expect(filled).toMatchObject({
      track: {
        title: 'Numb / Encore',
        artist: 'Jay-Z; Linkin Park',
        albumArtist: 'Jay-Z; Linkin Park',
        album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
        trackNumber: 4,
        year: 2004,
        genre: 'Nu metal',
      },
      single: false,
      albumCover: { preview: 'data:image/jpeg;base64,/9j/', url: coverUrl },
      // Everything else about the form stays as it was.
      cover: form.cover,
      back: form.back,
      probe: form.probe,
    });
    expect(form.albumCover).toBeUndefined();
  });

  it('brings no cover when its album has none', () => {
    expect(withMatch(form, match, { ...details, cover: null, coverUrl: null }).albumCover).toBeNull();
  });

  it('downloads with the album cover, and with the video’s thumbnail again once that is gone back to', () => {
    const filled = withMatch(form, match, details);
    const [item] = formItems(filled);
    // The app is told where the whole cover is; the small copy stays in the form.
    expect(item).toEqual({
      url: form.probe.url,
      track: filled.track,
      title: form.probe.title,
      thumbnail: form.probe.thumbnail,
      durationSec: 205,
      coverUrl,
    });
    expect(trackMetaSchema.safeParse(item?.track).success).toBe(true);
    expect(formItems({ ...filled, albumCover: null })[0]).not.toHaveProperty('coverUrl');
    // A form no lookup touched asks for the thumbnail, as before.
    expect(formItems(form)[0]).not.toHaveProperty('coverUrl');
  });
});

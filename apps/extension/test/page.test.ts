import { describe, expect, it } from 'vitest';

import {
  trackMetaSchema,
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
  justVideo,
  openPage,
  reviewItems,
  reviewOf,
  settledView,
  singleAlbum,
  tagsOf,
  videoOf,
  withMatch,
  type Form,
  type PageSource,
  type PageState,
  type PageStep,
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
      message: 'Looking up the video…',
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

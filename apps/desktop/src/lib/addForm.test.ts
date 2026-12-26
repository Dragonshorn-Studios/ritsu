import {
  enqueueItemSchema,
  offeredEntries,
  trackMetaSchema,
  type AlbumRelease,
  type BatchTags,
  type PlaylistEntry,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';
import { describe, expect, it } from 'vitest';

import {
  albumCoverOf,
  applyReviewAlbum,
  justThisVideoForm,
  reviewMatchedOnly,
  reviewThumbnailsAgain,
  videoItem,
  withMatch,
  type TrackProbe,
} from './addForm';

const video: TrackProbe = {
  kind: 'track',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  videoId: 'dQw4w9WgXcQ',
  title: 'Rick Astley - Never Gonna Give You Up (Official Video)',
  track: {
    title: 'Never Gonna Give You Up',
    artist: 'Rick Astley',
    album: 'Whenever You Need Somebody',
    albumArtist: 'Rick Astley',
    trackNumber: 1,
    year: 1987,
    genre: 'Pop',
  },
  durationSec: 213,
  thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
  channel: 'Rick Astley',
};

const meta: TrackMeta = {
  title: 'Numb/Encore',
  artist: 'Linkin Park',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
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

const notACover = { isCover: false, originalArtist: '' };

describe('the form for one video', () => {
  it('fills the tags from a chosen match and its album', () => {
    expect(withMatch(meta, match, details)).toEqual({
      title: 'Numb / Encore',
      artist: 'Jay-Z; Linkin Park',
      album: 'MTV Ultimate Mash-Ups Presents: Collision Course',
      albumArtist: 'Jay-Z; Linkin Park',
      trackNumber: 4,
      year: 2004,
      genre: 'Nu metal',
    });
    // The form is read once the album has answered, which can take a moment:
    // a title typed meanwhile is the one meant, not the one at the click.
    expect(withMatch({ ...meta, title: 'Numb / Encore (Live)' }, match, details).title).toBe(
      'Numb / Encore (Live)',
    );
    // An album that names no artist of its own is the track's.
    expect(withMatch(meta, match, { ...details, albumArtists: '' }).albumArtist).toBe('Jay-Z; Linkin Park');
    // With no genre agreed on, the form’s stays.
    expect(withMatch({ ...meta, genre: 'Rock' }, match, { ...details, genres: [] }).genre).toBe('Rock');
  });

  it('downloads with the album cover, and with the video’s thumbnail again once that is gone back to', () => {
    const filled = withMatch(meta, match, details);
    const item = videoItem(video, filled, notACover, albumCoverOf(details));
    // The app is told where the whole cover is; the small copy stays in the form.
    expect(item).toEqual({
      url: video.url,
      track: filled,
      title: video.title,
      thumbnail: video.thumbnail,
      durationSec: 213,
      coverUrl,
    });
    expect(trackMetaSchema.safeParse(item.track).success).toBe(true);
    expect(enqueueItemSchema.safeParse(item).success).toBe(true);

    // Back to the video’s thumbnail, or no lookup at all: no cover is named.
    expect(videoItem(video, filled, notACover, null)).not.toHaveProperty('coverUrl');
    expect(enqueueItemSchema.safeParse(videoItem(video, meta, notACover, null)).success).toBe(true);
    // An album without a cover brings none, nor one whose whole copy cannot be had.
    expect(albumCoverOf({ ...details, cover: null, coverUrl: null })).toBeNull();
    expect(albumCoverOf({ ...details, coverUrl: null })).toBeNull();
  });

  it('says what the controls said of the track being a cover, or leaves it to the titles', () => {
    const marked = videoItem(video, meta, { isCover: true, originalArtist: ' Someone ' }, null);
    expect(marked.cover).toEqual({ isCover: true, originalArtist: 'Someone' });
    // Nothing was said of it, and the controls still say nothing.
    expect(videoItem(video, meta, notACover, null).cover).toBeUndefined();
    // A video whose titles spoke of a cover stays unticked once unticked.
    const hinted = { ...video, cover: { originalArtist: 'Someone' } } as TrackProbe;
    expect(videoItem(hinted, meta, notACover, null).cover).toEqual(notACover);
  });
});

describe('a playlist review after an album lookup', () => {
  const batch: BatchTags = { album: 'Album', albumArtist: 'Lorien Testard', year: null, genre: '', numbered: true };
  const entry = (url: string, title: string): PlaylistEntry => ({
    url,
    title,
    channel: 'Sandfall Interactive',
    durationSec: 170,
    track: { title, artist: 'Sandfall Interactive', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' },
  });
  const first = entry('https://www.youtube.com/watch?v=vid10000001', '01 - Alicia');
  const bonus = entry('https://www.youtube.com/watch?v=vid20000002', 'Bonus - Gestral Private Club');
  const withheld: PlaylistEntry = {
    url: '',
    title: 'Preview',
    channel: null,
    durationSec: 30,
    track: null,
    unavailableReason: 'SoundCloud offers only a 30-second preview of this track',
  };
  const release: AlbumRelease = {
    title: 'Clair Obscur: Expedition 33: Original Soundtrack',
    year: 2025,
    tracks: [{ title: 'Alicia', artists: 'Lorien Testard', lengthSec: 170 }],
    albumArtists: 'Lorien Testard',
    genres: ['Soundtrack'],
    cover: 'data:image/jpeg;base64,/9j/',
    coverUrl,
  };

  it('keeps matchedOnly off at first, preserves placed and matchedOnly across thumbnailsAgain and another release, and toggles off cleanly', () => {
    const applied = applyReviewAlbum([first, bonus, withheld], batch, null, release);
    expect(applied.placed).toBe(1);
    // `of` counts only the 2 available tracks, not the 3 total entries.
    expect(applied.release).toEqual({
      cover: { preview: release.cover, url: coverUrl },
      matchedOnly: false,
      placed: { on: 1, of: 2 },
    });
    expect(offeredEntries(applied.tracks, { matchedOnly: applied.release?.matchedOnly })).toHaveLength(2);

    // Turning matchedOnly on skips the bonus track, without mutating the previous release object.
    const skipping = reviewMatchedOnly(applied.release, true);
    expect(skipping).not.toBe(applied.release);
    expect(applied.release?.matchedOnly).toBe(false);
    expect(skipping).toEqual({
      cover: { preview: release.cover, url: coverUrl },
      matchedOnly: true,
      placed: { on: 1, of: 2 },
    });
    expect(offeredEntries(applied.tracks, { matchedOnly: skipping?.matchedOnly }).map((at) => at.url)).toEqual([first.url]);

    // Turning matchedOnly back off restores all available tracks, without mutating the skipping object.
    const keeping = reviewMatchedOnly(skipping, false);
    expect(keeping).not.toBe(skipping);
    expect(skipping?.matchedOnly).toBe(true);
    expect(keeping?.matchedOnly).toBe(false);
    expect(offeredEntries(applied.tracks, { matchedOnly: keeping?.matchedOnly }).map((at) => at.url)).toEqual([
      first.url,
      bonus.url,
    ]);

    // Turning it on before any release does nothing.
    expect(reviewMatchedOnly(null, true)).toBeNull();

    // Switching back to thumbnails keeps placed and matchedOnly on.
    const noCover = reviewThumbnailsAgain(applied.tracks, skipping);
    expect(noCover.release).toEqual({ cover: null, matchedOnly: true, placed: { on: 1, of: 2 } });
    expect(noCover.tracks[0]).not.toHaveProperty('coverUrl');
    expect(offeredEntries(noCover.tracks, { matchedOnly: noCover.release?.matchedOnly }).map((at) => at.url)).toEqual([first.url]);

    // Choosing a second release that holds neither keeps everything as it was, reporting placed: 0 with the available count.
    const none = applyReviewAlbum(noCover.tracks, applied.batch, noCover.release, {
      ...release,
      tracks: [{ title: 'Nowhere Near', artists: 'Lorien Testard', lengthSec: 100 }],
    });
    expect(none.placed).toBe(0);
    expect(offeredEntries(none.tracks)).toHaveLength(2);
    expect(none.release).toEqual(noCover.release);
    expect(none.tracks.map((at) => at.matched)).toEqual([true, undefined, undefined]);

    // Choosing a second release that matches the bonus track instead keeps matchedOnly on and offers the bonus track.
    const bonusUrl = 'https://coverartarchive.org/release/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/front';
    const second = applyReviewAlbum(noCover.tracks, applied.batch, noCover.release, {
      ...release,
      tracks: [{ title: 'Bonus - Gestral Private Club', artists: 'Lorien Testard', lengthSec: 170 }],
      coverUrl: bonusUrl,
    });
    expect(second.placed).toBe(1);
    expect(second.release).toEqual({
      cover: { preview: release.cover, url: bonusUrl },
      matchedOnly: true,
      placed: { on: 1, of: 2 },
    });
    expect(offeredEntries(second.tracks, { matchedOnly: second.release?.matchedOnly }).map((at) => at.url)).toEqual([bonus.url]);
  });

  it('opens Just this video with the review tags and cover even when that video was unmatched and skipped', () => {
    const bonusVideo: TrackProbe = { ...video, url: bonus.url, videoId: 'vid20000002', title: bonus.title };
    const missingVideo: TrackProbe = { ...video, url: 'https://www.youtube.com/watch?v=notinlist00', videoId: 'notinlist00' };
    expect(justThisVideoForm(bonusVideo, [first, bonus], batch, null)).toBeNull();
    const applied = applyReviewAlbum([first, bonus], batch, null, release);
    const skipping = reviewMatchedOnly(applied.release, true);
    expect(justThisVideoForm(missingVideo, applied.tracks, applied.batch, skipping)).toBeNull();
    expect(justThisVideoForm(bonusVideo, applied.tracks, applied.batch, skipping)).toEqual({
      meta: {
        title: bonus.title,
        artist: 'Lorien Testard',
        album: 'Clair Obscur: Expedition 33: Original Soundtrack',
        albumArtist: 'Lorien Testard',
        trackNumber: null,
        year: 2025,
        genre: 'Soundtrack',
      },
      albumCover: { preview: release.cover, url: coverUrl },
    });
    // With skipping and sequential numbering both on, opening a matched track after an unmatched one matches the album download's track number (1, not 2), while an unmatched track has no review number.
    const renumbered = { ...applied.batch, numbered: true };
    expect(justThisVideoForm(bonusVideo, applied.tracks, renumbered, skipping)?.meta.trackNumber).toBeNull();
    const firstVideo: TrackProbe = { ...video, url: first.url, videoId: 'vid10000001', title: first.title };
    expect(justThisVideoForm(firstVideo, applied.tracks, renumbered, skipping)?.meta.trackNumber).toBe(1);
    // Once thumbnails are back on, no album cover goes to the form, while the tags stay.
    const noCover = reviewThumbnailsAgain(applied.tracks, skipping);
    const afterThumbnails = justThisVideoForm(bonusVideo, noCover.tracks, applied.batch, noCover.release);
    expect(afterThumbnails?.albumCover).toBeNull();
    expect(afterThumbnails?.meta).toEqual(justThisVideoForm(bonusVideo, applied.tracks, applied.batch, skipping)?.meta);
  });
});

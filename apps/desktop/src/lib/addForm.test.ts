import { enqueueItemSchema, trackMetaSchema, type ReleaseDetails, type TrackMatch, type TrackMeta } from '@ritsu/protocol';
import { describe, expect, it } from 'vitest';

import { albumCoverOf, videoItem, withMatch, type TrackProbe } from './addForm';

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

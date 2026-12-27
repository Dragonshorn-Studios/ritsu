import { describe, expect, it } from 'vitest';

import { describeJob, jobSchema, tailOf, trackWord, type Job } from './index';

const done: Job = jobSchema.parse({
  id: 1,
  url: 'https://youtu.be/abc',
  videoId: 'abc',
  title: 'Video',
  track: { title: 'Song', artist: 'Artist', album: '', albumArtist: '', trackNumber: null, year: null, genre: '' },
  status: 'done',
  progress: 1,
  speedBps: null,
  etaSec: null,
  error: null,
  filePath: 'Artist/Album/01 - Song.mp3',
  source: 'app',
  batchId: null,
  batchTitle: null,
  thumbnail: null,
  durationSec: null,
  createdAt: 1,
  updatedAt: 1,
  finishedAt: 1,
});

describe('what became of a finished download', () => {
  it('names where its file was filed, unless the file is known to have left', () => {
    expect(describeJob(done)).toBe('Artist/Album/01 - Song.mp3');
    expect(describeJob({ ...done, fileLocation: 'folder' })).toBe('Artist/Album/01 - Song.mp3');
    expect(describeJob({ ...done, fileLocation: 'moved', movedTo: 'C:\\Music\\Artist\\Album\\01 - Song.mp3' })).toBe(
      'In your library at Album\\01 - Song.mp3',
    );
    expect(describeJob({ ...done, fileLocation: 'missing' })).toBe('The file is not in the music folder any more');
    expect(describeJob({ ...done, filePath: null })).toBe('Finished');
  });

  it('keeps the end of a path a player named', () => {
    expect(tailOf('C:\\Users\\me\\Music\\Rick Astley\\Album\\01 - Song.mp3')).toBe('Album\\01 - Song.mp3');
    expect(tailOf('/home/me/Music/Artist/Album/01 - Song.mp3')).toBe('Album/01 - Song.mp3');
    // Nothing to leave off.
    expect(tailOf('C:\\Song.mp3')).toBe('C:\\Song.mp3');
    expect(tailOf('Song.mp3')).toBe('Song.mp3');
    expect(tailOf(null)).toBe('');
    expect(tailOf(undefined)).toBe('');
  });

  it('says a SoundCloud track is looked up as a track, and a YouTube one as a video', () => {
    const probing = (url: string): string => describeJob({ ...done, url, status: 'probing' });
    expect(probing('https://soundcloud.com/forss/flickermood')).toBe('Looking up the track');
    expect(probing('https://on.soundcloud.com/qdzBWHKcafdYwHWW7')).toBe('Looking up the track');
    expect(probing('https://youtu.be/abc')).toBe('Looking up the video');
  });

  it('describes a queued slow-mode wait countdown and validates waitSec bounds', () => {
    expect(describeJob({ ...done, status: 'queued', waitSec: undefined })).toBe('Waiting in the queue');
    expect(describeJob({ ...done, status: 'queued', waitSec: 0 })).toBe('Waiting in the queue');
    expect(describeJob({ ...done, status: 'queued', waitSec: 14 })).toBe('Slowing down for YouTube · 14s left');
    expect(describeJob({ ...done, status: 'probing', waitSec: 14 })).toBe('Looking up the video');

    expect(jobSchema.safeParse({ ...done, status: 'queued', waitSec: 14 }).success).toBe(true);
    expect(jobSchema.safeParse({ ...done, status: 'queued', waitSec: 0 }).success).toBe(true);
    expect(jobSchema.safeParse({ ...done, status: 'queued', waitSec: -1 }).success).toBe(false);
    expect(jobSchema.safeParse({ ...done, status: 'queued', waitSec: 1.5 }).success).toBe(false);
    expect(jobSchema.safeParse({ ...done, status: 'queued', waitSec: 3601 }).success).toBe(false);
  });
});

describe('trackWord', () => {
  it('calls one thing to download a track on SoundCloud and a video on YouTube, by its address', () => {
    for (const link of ['https://soundcloud.com/forss/flickermood', 'https://on.soundcloud.com/qdzBWHKcafdYwHWW7', 'https://m.soundcloud.com/forss/sets/soulhack']) {
      expect(trackWord(link), link).toBe('track');
    }
    for (const link of ['https://youtu.be/abc', 'https://www.youtube.com/watch?v=abc', 'https://example.com/']) {
      expect(trackWord(link), link).toBe('video');
    }
  });
});

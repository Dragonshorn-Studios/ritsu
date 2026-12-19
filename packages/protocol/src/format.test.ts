import { describe, expect, it } from 'vitest';

import { describeJob, jobSchema, tailOf, type Job } from './index';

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
});

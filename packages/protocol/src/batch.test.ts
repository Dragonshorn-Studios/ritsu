import { describe, expect, it } from 'vitest';

import {
  batchActions,
  batchName,
  batchProgress,
  batchStartsOpen,
  countBatch,
  countInQueue,
  countTracks,
  describeAlbum,
  describeBatch,
  groupJobs,
  isDownloading,
  isRitsusToDelete,
  removalOf,
  showsTracks,
} from './batch';
import { jobSchema, type Job, type JobStatus } from './index';

/** A job as the app sends it, with what the test says otherwise. */
const job = (id: number, status: JobStatus, over: Partial<Job> = {}): Job =>
  jobSchema.parse({
    id,
    url: `https://soundcloud.com/forss/track-${id}`,
    videoId: '',
    title: `Track ${id}`,
    track: { title: `Track ${id}`, artist: 'Lone Alpha', album: 'Virtual Paradise', albumArtist: 'Lone Alpha', trackNumber: id, year: 2023, genre: '' },
    status,
    progress: 0,
    speedBps: null,
    etaSec: null,
    error: status === 'failed' ? 'The download failed' : null,
    filePath: status === 'done' ? 'Lone Alpha/Virtual Paradise/01.mp3' : null,
    source: 'app',
    batchId: null,
    batchTitle: null,
    thumbnail: null,
    durationSec: null,
    createdAt: id,
    updatedAt: 1,
    finishedAt: null,
    ...over,
  });

const paradise = (id: number, status: JobStatus, over: Partial<Job> = {}) =>
  job(id, status, { batchId: 'paradise', batchTitle: 'Virtual Paradise', ...over });
const other = (id: number, status: JobStatus, over: Partial<Job> = {}) =>
  job(id, status, { batchId: 'other', batchTitle: 'Collision Course', ...over });
const ids = (jobs: readonly Job[]) => jobs.map((one) => one.id);

describe('groupJobs', () => {
  it('puts the tracks of one batch under one name, where the first of them stood, and leaves every other track a row of its own', () => {
    const entries = groupJobs([
      job(1, 'done'),
      paradise(2, 'done'),
      job(3, 'queued'),
      paradise(4, 'failed'),
      paradise(5, 'downloading', { progress: 0.4 }),
    ]);
    expect(entries.map((entry) => (entry.kind === 'track' ? `track ${entry.job.id}` : `batch ${entry.title}`))).toEqual([
      'track 1',
      'batch Virtual Paradise',
      'track 3',
    ]);
    const batch = entries[1];
    expect(batch?.kind === 'batch' && ids(batch.jobs)).toEqual([2, 4, 5]);
    expect(batch?.kind === 'batch' && batch.id).toBe('paradise');
  });

  it('keeps batches apart, and a batch of one track is no group', () => {
    const entries = groupJobs([paradise(1, 'done'), other(2, 'done'), other(3, 'done'), job(4, 'done', { batchId: 'alone', batchTitle: 'A single' })]);
    expect(entries.map((entry) => entry.kind)).toEqual(['track', 'batch', 'track']);
    // A track alone keeps its batch's name on it; nothing is taken off the job.
    expect(entries[0]?.kind === 'track' && entries[0].job.batchTitle).toBe('Virtual Paradise');
    // A batch whose name was never said is still a batch.
    const unnamed = groupJobs([job(5, 'done', { batchId: 'x' }), job(6, 'done', { batchId: 'x' })])[0];
    expect(unnamed?.kind === 'batch' && unnamed.title).toBe('');
    expect(groupJobs([])).toEqual([]);
  });

  it('lists a batch’s tracks in the order they were queued, whatever became of each since', () => {
    // The list it is given is the window's, which is no order to list an
    // album in: what is in the queue comes first, and the newest finished
    // behind. Deliberately not in track order here, so that the sort is what
    // puts them right.
    const entries = groupJobs([paradise(4, 'done'), job(9, 'downloading'), paradise(3, 'failed'), paradise(1, 'downloading'), paradise(2, 'queued')]);
    expect(entries.map((entry) => entry.kind)).toEqual(['batch', 'track']);
    const batch = entries[0];
    expect(batch?.kind === 'batch' && ids(batch.jobs)).toEqual([1, 2, 3, 4]);
  });

  it('lists a download the list holds twice once, as the later copy has it', () => {
    // The window's list is two lists read one after the other: a track that
    // left the queue between the readings is in both, in each state.
    const entries = groupJobs([paradise(1, 'downloading', { progress: 0.4 }), paradise(2, 'queued'), paradise(1, 'done'), job(3, 'queued'), job(3, 'done')]);
    expect(entries.map((entry) => entry.kind)).toEqual(['batch', 'track']);
    const batch = entries[0];
    expect(batch?.kind === 'batch' && ids(batch.jobs)).toEqual([1, 2]);
    // Counted once, and as downloaded.
    expect(batch?.kind === 'batch' && describeBatch(countBatch(batch.jobs))).toBe('1 of 2 downloaded · 1 waiting');
    expect(entries[1]?.kind === 'track' && entries[1].job.status).toBe('done');
  });
});

describe('the headings', () => {
  it('count every track under Recent, and under Downloading only those still in the queue', () => {
    const entries = groupJobs([job(1, 'done'), paradise(2, 'done'), paradise(3, 'queued'), job(4, 'queued')]);
    expect(countTracks(entries)).toBe(4);
    // An album's finished tracks are listed with it under Downloading; they
    // are not being downloaded again, and were never counted there.
    expect(countInQueue(entries)).toBe(2);
    expect(countInQueue(groupJobs([paradise(1, 'done'), paradise(2, 'done')]))).toBe(0);
  });
});

describe('isDownloading', () => {
  it('keeps a batch whole: under Downloading while any of its tracks is in the queue, in Recent once none is', () => {
    // Finished and missed tracks are listed with the rest of their album
    // while it is still coming, so that the album is never split in two.
    const coming = groupJobs([paradise(1, 'done'), paradise(2, 'failed'), paradise(3, 'queued'), paradise(4, 'downloading')]);
    expect(coming).toHaveLength(1);
    expect(isDownloading(coming[0]!)).toBe(true);
    const through = groupJobs([paradise(1, 'done'), paradise(2, 'cancelled'), paradise(3, 'done')]);
    expect(isDownloading(through[0]!)).toBe(false);
    // A track on its own by whether it is still in the queue.
    expect(isDownloading({ kind: 'track', job: job(5, 'tagging') })).toBe(true);
    expect(isDownloading({ kind: 'track', job: job(5, 'done') })).toBe(false);
    expect(isDownloading({ kind: 'track', job: job(5, 'cancelled') })).toBe(false);
  });
});

describe('a batch, in numbers and in words', () => {
  it('counts what became of its tracks', () => {
    expect(
      countBatch([paradise(1, 'done'), paradise(2, 'done'), paradise(3, 'downloading'), paradise(4, 'queued'), paradise(5, 'queued'), paradise(6, 'failed'), paradise(7, 'cancelled')]),
    ).toEqual({ total: 7, done: 2, running: 1, waiting: 2, missed: 2 });
    // Being looked up and being tagged are being worked on, as downloading is.
    expect(countBatch([paradise(1, 'probing'), paradise(2, 'tagging')])).toEqual({ total: 2, done: 0, running: 2, waiting: 0, missed: 0 });
  });

  it('is said in words: how many are downloaded, how many to try again, how many waiting', () => {
    const said = (jobs: Job[]) => describeBatch(countBatch(jobs));
    expect(said([paradise(1, 'done'), paradise(2, 'done'), paradise(3, 'queued'), paradise(4, 'queued'), paradise(5, 'downloading')])).toBe(
      '2 of 5 downloaded · 2 waiting',
    );
    // Some missed while the rest is still coming.
    expect(said([paradise(1, 'done'), paradise(2, 'failed'), paradise(3, 'cancelled'), paradise(4, 'queued'), paradise(5, 'probing')])).toBe(
      '1 of 5 downloaded · 2 to try again · 1 waiting',
    );
    // Through, with some missed.
    expect(said([paradise(1, 'done'), paradise(2, 'done'), paradise(3, 'failed'), paradise(4, 'cancelled')])).toBe(
      '2 of 4 downloaded · 2 to try again',
    );
    // Wholly downloaded.
    expect(said([paradise(1, 'done'), paradise(2, 'done'), paradise(3, 'done')])).toBe('All 3 downloaded');
  });

  it('is shown open while any track is still to come, or some was missed, and folded once all are downloaded', () => {
    const opens = (jobs: Job[]) => batchStartsOpen(countBatch(jobs));
    expect(opens([paradise(1, 'queued'), paradise(2, 'queued')])).toBe(true);
    expect(opens([paradise(1, 'downloading'), paradise(2, 'done')])).toBe(true);
    expect(opens([paradise(1, 'done'), paradise(2, 'failed')])).toBe(true);
    expect(opens([paradise(1, 'done'), paradise(2, 'done')])).toBe(false);
  });

  it('shows its tracks as the user chose, and only without a choice as its state asks', () => {
    const coming = countBatch([paradise(1, 'queued'), paradise(2, 'done')]);
    expect(showsTracks(undefined, coming)).toBe(true);
    // Folded by hand, it stays folded while it runs.
    expect(showsTracks(false, coming)).toBe(false);
    const through = countBatch([paradise(1, 'done'), paradise(2, 'done')]);
    expect(showsTracks(undefined, through)).toBe(false);
    expect(showsTracks(true, through)).toBe(true);
  });

  it('shows how much is downloaded: a track through counts whole, one being worked on by its progress, one waiting or missed not at all', () => {
    expect(batchProgress([paradise(1, 'done'), paradise(2, 'failed'), paradise(3, 'cancelled'), paradise(4, 'downloading', { progress: 0.5 }), paradise(5, 'queued'), paradise(6, 'tagging', { progress: 1 })])).toBeCloseTo(2.5 / 6);
    expect(batchProgress([paradise(1, 'done'), paradise(2, 'done')])).toBe(1);
    expect(batchProgress([paradise(1, 'queued'), paradise(2, 'queued')])).toBe(0);
    // An album whose every track failed has an empty bar, not a full one.
    expect(batchProgress([paradise(1, 'failed'), paradise(2, 'cancelled')])).toBe(0);
    // A waiting track counts for nothing whatever progress it carries. The
    // core zeroes it when queueing again; this does not lean on that.
    expect(batchProgress([paradise(1, 'queued', { progress: 0.7 })])).toBe(0);
    expect(batchProgress([])).toBe(0);
  });

  it('acts on the tracks that were missed with Try again, and on those in the queue with Cancel', () => {
    const actions = batchActions([paradise(1, 'failed'), paradise(2, 'cancelled'), paradise(3, 'done'), paradise(4, 'queued'), paradise(5, 'downloading')]);
    expect(ids(actions.again)).toEqual([1, 2]);
    expect(ids(actions.cancel)).toEqual([4, 5]);
  });

  it('says who made the album and when it came out, as its first track says, and nothing of a playlist', () => {
    expect(describeAlbum([paradise(1, 'done'), paradise(2, 'done')])).toBe('Lone Alpha · 2023');
    // By the album's artist, whoever of them made this track, and dated as it is.
    const kyOresu = { title: 'Here We Go', artist: 'kyOresu', album: 'Virtual Paradise', albumArtist: 'Lone Alpha', trackNumber: 2, year: 2022, genre: '' };
    expect(describeAlbum([paradise(1, 'done', { track: kyOresu }), paradise(2, 'done')])).toBe('Lone Alpha · 2022');
    // With no album artist, the track's own artist; with no year, or one that says nothing, nothing of one.
    const noAlbumArtist = { title: 'T', artist: 'Mori Calliope', album: 'Virtual Paradise', albumArtist: '', trackNumber: null, year: null, genre: '' };
    expect(describeAlbum([paradise(1, 'done', { track: noAlbumArtist }), paradise(2, 'done', { track: noAlbumArtist })])).toBe('Mori Calliope');
    expect(describeAlbum([paradise(1, 'done', { track: { ...noAlbumArtist, year: 0 } }), paradise(2, 'done', { track: noAlbumArtist })])).toBe('Mori Calliope');
    // A playlist's tracks are each their own: one track's artist and year would speak for the rest.
    expect(describeAlbum([paradise(1, 'done', { track: { ...noAlbumArtist, album: 'First' } }), paradise(2, 'done', { track: { ...noAlbumArtist, album: 'Second' } })])).toBe('');
    expect(describeAlbum([paradise(1, 'done', { track: { ...noAlbumArtist, album: '' } }), paradise(2, 'done', { track: { ...noAlbumArtist, album: '' } })])).toBe('');
    expect(describeAlbum([])).toBe('');
  });

  it('is called by its name, and with none by a plain word', () => {
    const named = groupJobs([other(1, 'done'), other(2, 'done')])[0];
    expect(named?.kind === 'batch' && batchName(named)).toBe('Collision Course');
    const unnamed = groupJobs([job(1, 'done', { batchId: 'x' }), job(2, 'done', { batchId: 'x' })])[0];
    expect(unnamed?.kind === 'batch' && batchName(unnamed)).toBe('Untitled');
  });
});

describe('taking a batch off the list', () => {
  it('deletes the files that are Ritsu’s to delete, and only those: not one a player took away, nor one that is gone', () => {
    const filed = paradise(1, 'done');
    const moved = paradise(2, 'done', { fileLocation: 'moved' });
    const gone = paradise(3, 'done', { fileLocation: 'missing' });
    // A track that failed after its file was filed keeps it.
    const half = paradise(4, 'failed', { filePath: 'Lone Alpha/Virtual Paradise/04 - Track 4.mp3' });
    const failed = paradise(5, 'failed', { filePath: null });
    expect([filed, moved, gone, half, failed].map(isRitsusToDelete)).toEqual([true, false, false, true, false]);
    expect(removalOf([filed, moved, gone, half, failed], true)).toEqual({ ids: [1, 2, 3, 4, 5], deleteFiles: [1, 4] });
    // Without the choice, nothing is deleted.
    expect(removalOf([filed, half], false)).toEqual({ ids: [1, 4], deleteFiles: [] });
    expect(removalOf([], true)).toEqual({ ids: [], deleteFiles: [] });
  });
});

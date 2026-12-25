/**
 * The downloads of one batch, an album's tracks for instance, as the queue
 * lists them: under one name, each a row of its own beneath. The rules are
 * kept here, apart from the window that draws them, so that they can be
 * tested without it.
 */
import { isActive } from './format';
import type { Job } from './index';

/** A batch as the queue lists it: the tracks of one list, and never fewer than one. */
export type Batch = { kind: 'batch'; id: string; title: string; jobs: [Job, ...Job[]] };

/** One thing in a list of downloads: a track on its own, or a batch. */
export type QueueEntry = { kind: 'track'; job: Job } | Batch;

/** How many tracks a list of downloads holds: a batch counts as its tracks. */
export function countTracks(entries: readonly QueueEntry[]): number {
  return entries.reduce((count, entry) => count + (entry.kind === 'track' ? 1 : entry.jobs.length), 0);
}

/**
 * How many of a list's tracks are still in the queue: a track on its own by
 * whether it is, a batch by how many of its tracks are. That is what
 * "Downloading" counts, as it always counted the tracks in the queue, and
 * not the finished ones an album lists with it.
 */
export function countInQueue(entries: readonly QueueEntry[]): number {
  return entries.reduce(
    (count, entry) =>
      count + (entry.kind === 'track' ? Number(isActive(entry.job.status)) : entry.jobs.filter((job) => isActive(job.status)).length),
    0,
  );
}

/**
 * Puts downloads in order for the queue: a batch of two or more under one
 * name, standing where the first of its tracks in the list stood, and every
 * track outside a batch a row of its own in the order it came, a batch of
 * one being no group. A batch's tracks are listed in the order they were
 * queued, whatever became of each of them since, as an album's tracks keep
 * their places. A download the list holds twice is listed once, as the
 * later copy has it: the window's list is two lists read one after the
 * other, and a download that left the queue between the readings is in both.
 */
export function groupJobs(listed: readonly Job[]): QueueEntry[] {
  const jobs = [...new Map(listed.map((job) => [job.id, job] as const)).values()];
  const entries: QueueEntry[] = [];
  const batches = new Map<string, Batch>();
  for (const job of jobs) {
    if (!job.batchId) {
      entries.push({ kind: 'track', job });
      continue;
    }
    const known = batches.get(job.batchId);
    if (known) {
      known.jobs.push(job);
      continue;
    }
    const batch: Batch = { kind: 'batch', id: job.batchId, title: job.batchTitle ?? '', jobs: [job] };
    batches.set(job.batchId, batch);
    entries.push(batch);
  }
  return entries.map((entry) => {
    if (entry.kind !== 'batch') {
      return entry;
    }
    // The list it was given has what is in the queue first and the newest
    // finished behind: of a batch, that is no order to list an album in.
    const queued = [...entry.jobs].sort((a, b) => a.id - b.id);
    const [first, ...rest] = queued;
    if (!first || rest.length === 0) {
      return { kind: 'track' as const, job: first ?? entry.jobs[0] };
    }
    return { ...entry, jobs: [first, ...rest] };
  });
}

/** What a batch is called by: its name, and with none a plain word, as the line under it still says whose it is. */
export function batchName(batch: Batch): string {
  return batch.title || 'Untitled';
}

/**
 * Whether a download belongs under Downloading, rather than Recent: a track
 * by whether it is still in the queue, and a batch by whether any of its
 * tracks is, so that an album is never split between the two lists.
 */
export function isDownloading(entry: QueueEntry): boolean {
  return entry.kind === 'track' ? isActive(entry.job.status) : entry.jobs.some((job) => isActive(job.status));
}

/** What became of a batch's tracks, counted. */
export type BatchCount = {
  /** Every track of the batch. */
  total: number;
  done: number;
  /** Being looked up, downloaded or tagged. */
  running: number;
  /** Waiting in the queue. */
  waiting: number;
  /** Failed or cancelled: what "Try again" is for. */
  missed: number;
};

export function countBatch(jobs: readonly Job[]): BatchCount {
  const count: BatchCount = { total: jobs.length, done: 0, running: 0, waiting: 0, missed: 0 };
  for (const job of jobs) {
    if (job.status === 'done') {
      count.done += 1;
    } else if (job.status === 'queued') {
      count.waiting += 1;
    } else if (isActive(job.status)) {
      count.running += 1;
    } else {
      count.missed += 1;
    }
  }
  return count;
}

/** What the name line of a batch says of it. */
export function describeBatch(count: BatchCount): string {
  if (count.done === count.total) {
    return `All ${count.total} downloaded`;
  }
  return [
    `${count.done} of ${count.total} downloaded`,
    count.missed > 0 ? `${count.missed} to try again` : '',
    count.waiting > 0 ? `${count.waiting} waiting` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Whether a batch shows its tracks until the user says otherwise: while any
 * is still to come, and when some were missed. One wholly downloaded is
 * folded to its name.
 */
export function batchStartsOpen(count: BatchCount): boolean {
  return count.done < count.total;
}

/**
 * Whether a batch shows its tracks: what the user chose for it, and until
 * then what its state asks for.
 */
export function showsTracks(choice: boolean | undefined, count: BatchCount): boolean {
  return choice ?? batchStartsOpen(count);
}

/** What the buttons of a batch's name line act on: the tracks "Try again" queues again, and those "Cancel" calls off. */
export function batchActions(jobs: readonly Job[]): { again: Job[]; cancel: Job[] } {
  return {
    again: jobs.filter((job) => !isActive(job.status) && job.status !== 'done'),
    cancel: jobs.filter((job) => isActive(job.status)),
  };
}

/**
 * How much of the batch is downloaded, from 0 to 1: a track counts whole
 * once it is, one being worked on by its progress, and one waiting or missed
 * not at all. An album whose every track failed shows an empty bar, not a
 * full one.
 */
export function batchProgress(jobs: readonly Job[]): number {
  if (jobs.length === 0) {
    return 0;
  }
  const downloaded = jobs.reduce((sum, job) => {
    if (job.status === 'done') {
      return sum + 1;
    }
    return job.status === 'downloading' || job.status === 'tagging' ? sum + job.progress : sum;
  }, 0);
  return downloaded / jobs.length;
}

/**
 * Who made the batch and when it came out, as its first track says, for the
 * line under its name. Said only of the tracks of one album: a playlist's
 * are each their own, and one track's artist and year would speak for the
 * rest.
 */
export function describeAlbum(jobs: readonly Job[]): string {
  const first = jobs[0]?.track;
  if (!first?.album || !jobs.every((job) => job.track.album === first.album)) {
    return '';
  }
  return [first.albumArtist || first.artist, first.year].filter(Boolean).join(' · ');
}

/**
 * Whether a download's file is Ritsu's to delete: one Ritsu filed in the
 * music folder, still there. A file a player has filed elsewhere is the
 * player's now, and one that is gone needs no deleting. A track that failed
 * after its file was filed keeps that file, and it counts.
 */
export function isRitsusToDelete(job: Job): boolean {
  return Boolean(job.filePath) && job.fileLocation !== 'moved' && job.fileLocation !== 'missing';
}

/** What is asked of the app to take downloads off the list: each by id, and which of them to delete the file of. */
export function removalOf(jobs: readonly Job[], deleteFile: boolean): { ids: number[]; deleteFiles: number[] } {
  return {
    ids: jobs.map((job) => job.id),
    deleteFiles: deleteFile ? jobs.filter(isRitsusToDelete).map((job) => job.id) : [],
  };
}

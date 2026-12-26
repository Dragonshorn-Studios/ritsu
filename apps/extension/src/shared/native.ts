/**
 * Talking to the desktop app over native messaging.
 *
 * The browser starts Ritsu's own executable as a "host" and hands the
 * extension a port to it; that host relays to the running app. Every request
 * is answered once, and the app pushes `jobs` events while the port is open.
 */
import {
  albumMatchSchema,
  albumReleaseSchema,
  IDS,
  jobSchema,
  nativeEventSchema,
  nativeResponseSchema,
  originalArtistCandidateSchema,
  pongSchema,
  probeResultSchema,
  releaseDetailsSchema,
  trackMatchSchema,
  type AlbumMatch,
  type AlbumRelease,
  type EnqueueItem,
  type ErrorCode,
  type Job,
  type NativeError,
  type OriginalArtistCandidate,
  type Pong,
  type ProbeResult,
  type ReleaseDetails,
  type TrackMatch,
} from '@ritsu/protocol';
import { z } from 'zod';

import { extension, type Port } from './browser';

/** The name the desktop app registers with the browsers. */
export const NATIVE_HOST_NAME = IDS.hostName;

/** How long a request may take. Looking a video up can be slow. */
const REQUEST_TIMEOUT_MS = 60000;

/** An error from the app, or from the attempt to reach it. */
export class RitsuError extends Error {
  constructor(
    public readonly code: ErrorCode | 'host_unreachable' | 'unsupported' | 'internal',
    message: string,
  ) {
    super(message);
    this.name = 'RitsuError';
  }
}

/** Turns anything thrown into a `RitsuError`. */
export function toRitsuError(error: unknown): RitsuError {
  if (error instanceof RitsuError) {
    return error;
  }
  return new RitsuError('internal', error instanceof Error ? error.message : String(error));
}

const jobList = z.array(jobSchema);
const candidateList = z.array(originalArtistCandidateSchema);
const matchList = z.array(trackMatchSchema);

/** Sends only what is set: a download without a cover mark sends no `cover`, and one without an album cover sends no `coverUrl`. */
function omitUnsent(items: EnqueueItem[]): EnqueueItem[] {
  return items.map((item) => {
    const { cover, coverUrl, ...rest } = item;
    return { ...rest, ...(cover != null ? { cover } : {}), ...(coverUrl ? { coverUrl } : {}) };
  });
}

/**
 * The fields an app may be from before, in the order the app learned them,
 * each with where it is sent: on each download, or on the request itself.
 * An app that does not know one learned nothing after it either, so a
 * refusal takes that one and every one after it off.
 */
const LEARNED = [
  { field: 'cover', of: 'item' },
  { field: 'coverUrl', of: 'item' },
  { field: 'batchTitle', of: 'request' },
] as const;

type Learned = (typeof LEARNED)[number];
/** A field that an app from before it was known refuses. */
type Refused = Learned['field'];
/** One of them that is sent on each download. */
type ItemField = Extract<Learned, { of: 'item' }>['field'];

const ofAnItem = (field: Refused): field is ItemField =>
  LEARNED.some((learned) => learned.field === field && learned.of === 'item');

/** Takes fields off every item, for an app that refused them. */
function without(items: EnqueueItem[], fields: readonly ItemField[]): EnqueueItem[] {
  return items.map((item) => {
    const kept: EnqueueItem = { ...item };
    for (const field of fields) {
      delete kept[field];
    }
    return kept;
  });
}

/** What to leave out for an app that refused a field: that one, and every one the app learned after. */
function since(field: Refused): Refused[] {
  const fields: readonly Refused[] = LEARNED.map((learned) => learned.field);
  return fields.slice(fields.indexOf(field));
}

/** The field an older app refused for being unknown to it, when its error says which; `null` for any other failure. */
function refusedField(code: string, message: string): Refused | null {
  if (code !== 'invalid_request') {
    return null;
  }
  // Spelled with the backtick that follows the name, so that `cover` is not `coverUrl`.
  for (const { field } of LEARNED) {
    if (message.includes(`unknown field \`${field}\``)) {
      return field;
    }
  }
  return null;
}

/** What the browser said when the port broke off, in words. */
function explainDisconnect(lastError: string | undefined): RitsuError {
  const raw = lastError?.trim();
  if (raw && /not found/i.test(raw)) {
    return new RitsuError(
      'host_unreachable',
      'This browser has no Ritsu to talk to. Open the Ritsu app once so that it registers itself, ' +
        `then try again. If that does not help, add this copy's id (${extension.runtime.id}) in Ritsu under Settings → Browser extension.`,
    );
  }
  return new RitsuError(
    'host_unreachable',
    raw
      ? `The connection to Ritsu broke off: ${raw}`
      : 'The connection to Ritsu broke off. Is the app still running?',
  );
}

export type JobsHandler = (jobs: Job[]) => void;
export type DisconnectHandler = (error: RitsuError) => void;

export class RitsuConnection {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (data: unknown) => void;
      reject: (error: RitsuError) => void;
      timer: ReturnType<typeof setTimeout>;
      /** The popup can do without the answer: an older app may not know the request. */
      optional: boolean;
      /** Sent one of these on at least one item, so an app from before it may refuse them under no id. */
      sends: Refused[];
    }
  >();
  private closed = false;

  private constructor(
    private readonly port: Port,
    private readonly onJobs: JobsHandler,
    private readonly onDisconnect: DisconnectHandler,
  ) {
    port.onMessage.addListener((message) => this.receive(message));
    port.onDisconnect.addListener(() => this.brokeOff());
  }

  /** Connects to the app, starting it if it is not running. */
  static open(onJobs: JobsHandler, onDisconnect: DisconnectHandler): RitsuConnection {
    let port: Port;
    try {
      port = extension.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (error) {
      throw explainDisconnect(error instanceof Error ? error.message : undefined);
    }
    return new RitsuConnection(port, onJobs, onDisconnect);
  }

  ping(): Promise<Pong> {
    return this.request({ type: 'ping' }, pongSchema);
  }

  probe(url: string): Promise<ProbeResult> {
    return this.request({ type: 'probe', url }, probeResultSchema);
  }

  /**
   * Queues downloads. Those sent under a name, a review's tracks for
   * instance, are queued by the app as one batch, so that its window lists
   * them together. An app from before a field refuses it before queueing
   * anything, and is asked once more without it, without the fields it
   * learned after it and without the name: the downloads still go through.
   */
  async enqueue(items: EnqueueItem[], batchTitle?: string): Promise<Job[]> {
    const prepared = omitUnsent(items);
    // What is sent is what the app keeps: a name with nothing but spaces around it is no name.
    const title = batchTitle?.trim() || undefined;
    const sends: Refused[] = [];
    if (prepared.some((item) => item.cover !== undefined)) {
      sends.push('cover');
    }
    if (prepared.some((item) => item.coverUrl !== undefined)) {
      sends.push('coverUrl');
    }
    if (title !== undefined) {
      sends.push('batchTitle');
    }
    try {
      // The downloads go before the name. An app names the first field it
      // does not know, in the order sent, so one from before both refuses a
      // download's field first, and the name goes with it in the asking again.
      return await this.request({ type: 'enqueue', items: prepared, ...(title ? { batchTitle: title } : {}) }, jobList, { sends });
    } catch (error) {
      // An app from before a field rejects it at deserialization (before
      // queueing anything): ask once more without it, and without whatever
      // came after it, so that downloads still go through.
      const refused = error instanceof RitsuError ? refusedField(error.code, error.message) : null;
      const gone = refused ? since(refused) : [];
      if (!gone.some((field) => sends.includes(field))) {
        throw error;
      }
      // The name is the newest of these fields, so an app that refused any of
      // them is from before it as well: it is left off every time. A field
      // learned after the name would need the name kept when that field alone
      // is refused.
      return this.request({ type: 'enqueue', items: without(prepared, gone.filter(ofAnItem)) }, jobList);
    }
  }

  cancel(jobId: number): Promise<Job> {
    return this.request({ type: 'cancel', jobId }, jobSchema);
  }

  /** What became of each of these videos: the job still waiting or running for it, and its newest download. */
  history(urls: string[]): Promise<Job[]> {
    return this.request({ type: 'history', urls }, jobList, { optional: true });
  }

  /** Videos of a song, for finding whom it was originally by: the candidates, the ones named most often first. */
  findOriginal(title: string): Promise<OriginalArtistCandidate[]> {
    return this.request({ type: 'findOriginal', title }, candidateList, { optional: true });
  }

  /**
   * Tracks MusicBrainz holds that may be this one, the ones that say most
   * about them first. The video's length, when it is known, tells one
   * recording of a song from another.
   */
  lookup(title: string, artist?: string, durationSec?: number): Promise<TrackMatch[]> {
    return this.request(
      { type: 'lookup', title, ...(artist ? { artist } : {}), ...(durationSec === undefined ? {} : { durationSec }) },
      matchList,
      { optional: true },
    );
  }

  /** What the album of a match says about itself: its artists, its genres and its cover. */
  lookupRelease(releaseId: string, releaseGroupId?: string): Promise<ReleaseDetails> {
    return this.request(
      { type: 'lookupRelease', releaseId, ...(releaseGroupId ? { releaseGroupId } : {}) },
      releaseDetailsSchema,
      { optional: true },
    );
  }

  /** The releases MusicBrainz holds that may be the album a list of so many tracks is, the likeliest first. */
  lookupAlbum(title: string, trackCount: number): Promise<AlbumMatch[]> {
    return this.request({ type: 'lookupAlbum', title, trackCount }, z.array(albumMatchSchema), {
      optional: true,
    });
  }

  /** A release's tracks, and what the album says about itself. */
  lookupAlbumRelease(releaseId: string, releaseGroupId?: string): Promise<AlbumRelease> {
    return this.request(
      { type: 'lookupAlbumRelease', releaseId, ...(releaseGroupId ? { releaseGroupId } : {}) },
      albumReleaseSchema,
      { optional: true },
    );
  }

  /** Brings the app's window to the front. */
  show(): Promise<null> {
    return this.request({ type: 'show' }, z.null());
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
    }
    this.pending.clear();
    this.port.disconnect();
  }

  private request<T>(
    message: Record<string, unknown>,
    schema: z.ZodType<T>,
    { optional = false, sends = [] }: { optional?: boolean; sends?: Refused[] } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new RitsuError('host_unreachable', 'The connection to Ritsu is closed.'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RitsuError('unavailable', 'Ritsu did not answer in time.'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        timer,
        optional,
        sends,
        resolve: (data) => {
          const parsed = schema.safeParse(data);
          if (parsed.success) {
            resolve(parsed.data);
          } else {
            console.warn(
              `Ritsu answered request ${id} in a shape this extension does not know:`,
              z.prettifyError(parsed.error),
            );
            reject(new RitsuError('internal', 'Ritsu answered in a shape this extension does not know.'));
          }
        },
        reject,
      });
      this.port.postMessage({ id, ...message });
    });
  }

  private receive(message: unknown) {
    const event = nativeEventSchema.safeParse(message);
    if (event.success) {
      this.onJobs(event.data.data);
      return;
    }
    const response = nativeResponseSchema.safeParse(message);
    if (!response.success) {
      // Neither an event nor an answer. It is nothing to act on, but it is
      // said, as a list of jobs that quietly stops updating is hard to miss
      // and harder to explain.
      console.warn('Ritsu sent what this extension does not know. It is ignored:', z.prettifyError(response.error));
      return;
    }
    if (response.data.id === null) {
      // A failure sent under no id at all.
      if (!response.data.ok) {
        this.unsolicited(response.data.error);
      }
      return;
    }
    const waiter = this.pending.get(response.data.id);
    if (!waiter) {
      return;
    }
    this.pending.delete(response.data.id);
    clearTimeout(waiter.timer);
    if (response.data.ok) {
      waiter.resolve(response.data.data);
    } else {
      const { code, message: text } = response.data.error;
      // An older app that echoes request ids refuses an unknown optional
      // request as `invalid_request` with serde's `unknown variant` message.
      const mapped =
        waiter.optional && code === 'invalid_request' && text.includes('unknown variant `')
          ? 'unsupported'
          : code;
      waiter.reject(new RitsuError(mapped, text));
    }
  }

  /**
   * A failure sent under no id. Either the host itself is in trouble, or an
   * older app was asked something it does not know, and cannot say which
   * request it refused. Such a refusal is not trouble: it is answered by
   * refusing the oldest matching request, one refusal for one request, and
   * the rest carries on. Anything else under no id means the connection is
   * lost.
   */
  private unsolicited(error: NativeError) {
    if (error.code !== 'invalid_request') {
      this.onDisconnect(new RitsuError(error.code, error.message));
      return;
    }
    // An older app that refuses a download's field cannot say which download
    // it refused: the refusal goes to the oldest one that sent the field.
    const refused = refusedField(error.code, error.message);
    const match = refused
      ? [...this.pending].find(([, waiter]) => waiter.sends.includes(refused))
      : [...this.pending].find(([, waiter]) => waiter.optional);
    if (!match) {
      return;
    }
    const [id, waiter] = match;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    waiter.reject(new RitsuError(waiter.optional ? 'unsupported' : error.code, error.message));
  }

  private brokeOff() {
    if (this.closed) {
      return;
    }
    const error = explainDisconnect(extension.runtime.lastError?.message);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    this.closed = true;
    this.onDisconnect(error);
  }
}

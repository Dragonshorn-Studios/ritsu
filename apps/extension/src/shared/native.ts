/**
 * Talking to the desktop app over native messaging.
 *
 * The browser starts Ritsu's own executable as a "host" and hands the
 * extension a port to it; that host relays to the running app. Every request
 * is answered once, and the app pushes `jobs` events while the port is open.
 */
import {
  IDS,
  jobSchema,
  nativeEventSchema,
  nativeResponseSchema,
  originalArtistCandidateSchema,
  pongSchema,
  probeResultSchema,
  type EnqueueItem,
  type ErrorCode,
  type Job,
  type NativeError,
  type OriginalArtistCandidate,
  type Pong,
  type ProbeResult,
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

/** Removes an unset `cover` key so ordinary downloads send no `cover` field on the wire. */
function omitEmptyCover(items: EnqueueItem[]): EnqueueItem[] {
  return items.map((item) => {
    if (item.cover != null) {
      return item;
    }
    const { cover: _, ...rest } = item;
    return rest;
  });
}

/** Strips `cover` from every item, for an app from before `EnqueueItem` knew the field. */
function withoutCover(items: EnqueueItem[]): EnqueueItem[] {
  return items.map(({ cover: _, ...rest }) => rest);
}

/** Whether an error is an older app's `deny_unknown_fields` refusal of `EnqueueItem.cover`. */
function rejectedUnknownCoverField(error: unknown): boolean {
  return (
    error instanceof RitsuError &&
    error.code === 'invalid_request' &&
    error.message.includes('unknown field `cover`')
  );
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
      /** Sent `cover` on at least one item, so an app from before id-echoing may refuse it under no id. */
      sendsCover: boolean;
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

  async enqueue(items: EnqueueItem[]): Promise<Job[]> {
    const prepared = omitEmptyCover(items);
    const sendsCover = prepared.some((item) => item.cover !== undefined);
    try {
      return await this.request({ type: 'enqueue', items: prepared }, jobList, { sendsCover });
    } catch (error) {
      // An app from before `EnqueueItem.cover` rejects unknown fields at
      // deserialization (before queueing anything): retry once without `cover`
      // so downloads still go through.
      if (sendsCover && rejectedUnknownCoverField(error)) {
        return this.request({ type: 'enqueue', items: withoutCover(prepared) }, jobList);
      }
      throw error;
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
    { optional = false, sendsCover = false }: { optional?: boolean; sendsCover?: boolean } = {},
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
        sendsCover,
        resolve: (data) => {
          const parsed = schema.safeParse(data);
          if (parsed.success) {
            resolve(parsed.data);
          } else {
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
    const match = error.message.includes('unknown field `cover`')
      ? [...this.pending].find(([, waiter]) => waiter.sendsCover)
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

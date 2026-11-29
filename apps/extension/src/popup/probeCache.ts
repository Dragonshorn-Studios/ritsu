/**
 * What the app said when a page was last looked up.
 *
 * A popup is built afresh every time it opens, so without this each opening
 * would have the app run the lookup again. The browser's session storage
 * keeps the answers for as long as it runs; none of it reaches the disk.
 */
import { probeResultSchema, type ProbeResult } from '@ritsu/protocol';
import { z } from 'zod';

/** How long an answer is good for. What a video is called rarely changes. */
export const MAX_AGE_MS = 60 * 60 * 1000;

/** Pages kept, the ones answered latest first; a long playlist is sizable. */
export const MAX_ENTRIES = 20;

const PREFIX = 'probe:';

const storedSchema = z.object({ probedAt: z.number(), result: probeResultSchema });
type Stored = z.infer<typeof storedSchema>;

/** The part of `browser.storage.session` the cache needs. */
export interface StorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export class ProbeCache {
  /** Writes wait for one another: two that overlapped would each prune without seeing the other's entry. */
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly area: StorageArea) {}

  /** The answer kept for this page, when it is recent enough. */
  async read(key: string): Promise<ProbeResult | null> {
    const entry = (await this.entries())[PREFIX + key];
    if (!entry || Date.now() - entry.probedAt >= MAX_AGE_MS) {
      return null;
    }
    return entry.result;
  }

  write(key: string, result: ProbeResult): Promise<void> {
    this.writing = this.writing.then(() => this.writeNow(key, result));
    return this.writing;
  }

  private async writeNow(key: string, result: ProbeResult): Promise<void> {
    try {
      const entries = await this.entries();
      const current = PREFIX + key;
      entries[current] = { probedAt: Date.now(), result };
      // The entry being written first, so that it is never the one pruned
      // when two carry the same time.
      const newest = Object.entries(entries)
        .sort(
          ([aKey, a], [bKey, b]) => Number(bKey === current) - Number(aKey === current) || b.probedAt - a.probedAt,
        )
        .slice(0, MAX_ENTRIES);
      await this.area.set(Object.fromEntries(newest));
      await this.area.remove(Object.keys(entries).filter((name) => !newest.some(([kept]) => kept === name)));
    } catch {
      // A cache that cannot be written only costs the next opening a lookup.
    }
  }

  /** Every answer stored, leaving out whatever does not parse. */
  private async entries(): Promise<Record<string, Stored>> {
    try {
      const stored = await this.area.get(null);
      const entries: Record<string, Stored> = {};
      for (const [name, value] of Object.entries(stored)) {
        if (!name.startsWith(PREFIX)) {
          continue;
        }
        const parsed = storedSchema.safeParse(value);
        if (parsed.success) {
          entries[name] = parsed.data;
        }
      }
      return entries;
    } catch {
      // Without the storage every page is simply looked up again.
      return {};
    }
  }
}

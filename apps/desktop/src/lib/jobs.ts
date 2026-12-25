/** Doing the same thing to several downloads at once. */
import type { Job } from '@ritsu/protocol';

/**
 * Does one thing to each of these jobs, all at once, and waits for every
 * one of them. Each command tells the window itself, so there is nothing to
 * give back: one message for one click says the first failure, and only once
 * all were tried, as the ones that went through are not undone.
 */
export async function eachJob(jobs: readonly Job[], action: (job: Job) => Promise<unknown>): Promise<void> {
  const outcomes = await Promise.allSettled(jobs.map((job) => action(job)));
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      throw outcome.reason;
    }
  }
}

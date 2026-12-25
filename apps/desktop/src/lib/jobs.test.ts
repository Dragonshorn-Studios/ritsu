import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Job } from '@ritsu/protocol';

import { eachJob } from './jobs';

const here = dirname(fileURLToPath(import.meta.url));
const job = (id: number) => ({ id }) as Job;

/** A promise released by hand, so that a test decides when an action is done. */
const gate = () => {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
};
/** Whether a promise has settled, without waiting for it. */
const settled = (promise: Promise<unknown>) => {
  const state = { done: false };
  void promise.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    state.done = true;
  });
  return state;
};

describe('eachJob', () => {
  it('does one thing to each job, all at once, and waits for all of them', async () => {
    const slow = gate();
    const action = vi.fn(async (one: Job) => {
      if (one.id === 3) {
        await slow.opened;
      }
      return one.id;
    });
    const done = eachJob([job(1), job(2), job(3)], action);
    const state = settled(done);
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
    expect(state.done).toBe(false);
    slow.release();
    await expect(done).resolves.toBeUndefined();
    expect(state.done).toBe(true);
  });

  it('says one failure, the first of the list, once all of them were tried', async () => {
    const slow = gate();
    const action = vi.fn(async (one: Job) => {
      if (one.id === 1) {
        // The first of the list fails last: it is the one said.
        await slow.opened;
        throw new Error('Cancel the download before removing it.');
      }
      if (one.id === 2) {
        throw new Error('Job 2 does not exist.');
      }
    });
    const trying = eachJob([job(1), job(2), job(3)], action);
    const state = settled(trying);
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
    // Nothing is given up on: the slow one is waited for.
    expect(state.done).toBe(false);
    slow.release();
    await expect(trying).rejects.toThrow('Cancel the download before removing it.');
    expect(state.done).toBe(true);
  });

  it('does nothing, and says nothing, for no jobs at all', async () => {
    const action = vi.fn(async () => undefined);
    await expect(eachJob([], action)).resolves.toBeUndefined();
    expect(action).not.toHaveBeenCalled();
  });
});

describe('the agreement with the Rust half', () => {
  const source = (path: string) => readFileSync(resolve(here, path), 'utf8');

  it('the commands that act on a whole batch at once are asked for by the names the app answers to, and are registered', () => {
    const commands = source('../../src-tauri/src/commands.rs');
    const app = source('../../src-tauri/src/app.rs');
    const api = source('api.ts');
    // A command asked for that the app does not know fails when it is
    // clicked, and nowhere sooner.
    expect(commands).toMatch(/pub async fn retry_jobs\(ids: Vec<i64>, service: Core<'_>\) -> Result<Vec<Job>>/);
    expect(commands).toMatch(/service\.retry_many\(&ids\)/);
    expect(commands).toMatch(/pub async fn remove_jobs\(\s*ids: Vec<i64>,\s*delete_files: Vec<i64>,\s*service: Core<'_>,\s*\) -> Result<Removed>/);
    expect(commands).toMatch(/service\.remove_many\(&ids, &delete_files\)/);
    expect(app).toMatch(/^\s*commands::retry_jobs,/m);
    expect(app).toMatch(/^\s*commands::remove_jobs,/m);
    expect(api).toMatch(/invoke<Job\[\]>\('retry_jobs', \{ ids \}\)/);
    expect(api).toMatch(/invoke<Removed>\('remove_jobs', \{ ids, deleteFiles \}\)/);
  });

  it('what the app says of a removal is read as it says it: how many went, and which files stayed', () => {
    // Rust: `Removed { removed: usize, undeleted: Vec<String> }`, in camel case,
    // which is these names as they are.
    const shape = source('types.ts');
    expect(shape).toContain('removed: number;');
    expect(shape).toContain('undeleted: string[];');
  });
});

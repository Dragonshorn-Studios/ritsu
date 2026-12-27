import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SSRProvider } from '@fluentui/react-components';
import { groupJobs, type Job, type QueueEntry } from '@ritsu/protocol';
import { describe, expect, it, vi } from 'vitest';

import { chooseTracks } from '../lib/batchChoice';
import { QueueView, RemoveDialog } from './QueueView';

// The view reads the jobs from the app's shared state, which starts up with
// the window and cannot be rendered on its own.
const state = vi.hoisted(() => ({ jobs: [] as Job[] }));
vi.mock('../lib/ritsu', () => ({
  useRitsu: () => ({
    jobs: state.jobs,
    settings: { layoutTemplate: '{album_artist}/{album}/{track} - {title}' },
    setView: () => undefined,
    notify: () => undefined,
    report: () => undefined,
  }),
}));

// Fluent draws a dialog's surface through a portal, which a static render
// leaves out. A plain element in its place shows what the dialog puts inside.
vi.mock('@fluentui/react-components', async (original) => ({
  ...(await original<typeof import('@fluentui/react-components')>()),
  DialogSurface: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'dialog' }, children),
}));

/** A track of Forss's Soulhack, as the app describes a download. */
const job = (id: number, status: Job['status'], over: Partial<Job> = {}): Job => ({
  id,
  url: `https://soundcloud.com/forss/track-${id}`,
  videoId: '',
  title: `Forss - Track ${id}`,
  track: { title: `Track ${id}`, artist: 'Forss', album: 'Soulhack', albumArtist: 'Forss', trackNumber: id, year: 2003, genre: 'Electronic' },
  status,
  progress: status === 'downloading' ? 0.5 : status === 'done' ? 1 : 0,
  speedBps: null,
  etaSec: null,
  error: status === 'failed' ? 'SoundCloud has been asked too often from this machine.' : null,
  filePath: status === 'done' ? `Forss/Soulhack/${id} - Track ${id}.mp3` : null,
  source: 'extension',
  batchId: null,
  batchTitle: null,
  thumbnail: null,
  durationSec: 200,
  createdAt: id,
  updatedAt: 1,
  finishedAt: null,
  ...over,
});

/** A track of a batch, as an album's tracks are queued. */
const batch = (batchId: string, title: string | null) => (id: number, status: Job['status'], over: Partial<Job> = {}) =>
  job(id, status, { batchId, batchTitle: title, ...over });
const soulhack = batch('soulhack', 'Soulhack');
const collision = batch('collision', 'Collision Course');

/** What a track's row is named by. */
const row = (id: number) => `Forss – Track ${id}`;
/** What a batch's name line is named by: no row carries this title. */
const nameLine = 'title="Soulhack"';

/**
 * One static render of a component, as a render that draws it shows it:
 * nothing an effect adds afterwards is there. The provider is Fluent's own
 * requirement of a render on a server, which a static render is.
 */
const drawn = (component: ReactNode) => renderToStaticMarkup(createElement(SSRProvider, null, component));

/** The queue as one render shows it. */
const queue = () => drawn(createElement(QueueView));

/** Where each of these stands in the markup, to tell what is drawn above what. */
const places = (html: string, said: string[]) => said.map((text) => html.indexOf(text));

describe('the queue with albums grouped', () => {
  it('counts as it always did: the tracks in the queue under Downloading, every track under Recent', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'downloading'), soulhack(3, 'queued'), job(4, 'queued'), collision(5, 'done'), collision(6, 'done')];
    const html = queue();
    // The album's finished track is listed with it under Downloading, but it
    // is not being downloaded, and was never counted there.
    expect(html).toContain('Downloading (3)');
    expect(html).toContain('Recent (2)');
  });

  it('counts under Downloading the tracks in the queue alone, though it lists an album’s finished ones with it', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'queued'), job(3, 'done')];
    const html = queue();
    expect(html).toContain('Downloading (1)');
    expect(html).toContain(row(1));
    expect(html).toContain('Recent (1)');
  });

  it('keeps a batch under Downloading while any of its tracks is in the queue, its finished and missed ones listed with it', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'failed'), soulhack(3, 'queued')];
    const html = queue();
    expect(html).toContain('Downloading (1)');
    // The album is never split between the two lists.
    expect(html).toContain(row(1));
    expect(html).toContain(row(2));
    expect(html).toContain('Forss · 2003 · 1 of 3 downloaded · 1 to try again');
    expect(html).not.toContain('Recent (');
  });

  it('shows the tracks of a batch still coming, and folds one wholly downloaded to its name', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'queued'), collision(3, 'done'), collision(4, 'done')];
    const html = queue();
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Hide 2 tracks of Soulhack"');
    expect(html).toContain(row(1));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Show 2 tracks of Collision Course"');
    expect(html).not.toContain(row(3));
    expect(html).toContain('Forss · 2003 · All 2 downloaded');
    // One bar: nothing is left to show of how far the other is.
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
  });

  it('draws a batch as the user chose, the choice outliving the view', () => {
    // A view is left and made again on each change, so the choice cannot be
    // its state: it is kept elsewhere, and every drawing asks for it. Making
    // the choice takes a click, which a static render cannot; what it can say
    // is that a drawing goes by the choice over the batch's state.
    const kept = batch('kept-by-hand', 'Kept');
    state.jobs = [kept(1, 'done'), kept(2, 'done')];
    // Folded by its state, once all are downloaded; opened by the choice.
    expect(queue()).toContain('aria-expanded="false"');
    chooseTracks('kept-by-hand', true);
    expect(queue()).toContain('aria-expanded="true"');
    expect(queue()).toContain(row(1));
    // Still coming, so open by its state; folded by the choice, it stays so.
    chooseTracks('kept-by-hand', false);
    state.jobs = [kept(1, 'done'), kept(2, 'queued')];
    const html = queue();
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(row(1));
    expect(html).toContain('Downloading (1)');
  });

  it('stands where the first of its tracks stood, with its tracks under it and every other track a row of its own', () => {
    // One track was missed, so the batch shows its tracks.
    state.jobs = [job(1, 'done'), soulhack(2, 'failed'), soulhack(3, 'done'), job(4, 'done')];
    const html = queue();
    expect(html).toContain('Recent (4)');
    const at = places(html, [row(1), nameLine, row(2), row(3), row(4)]);
    expect(at.every((place) => place !== -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('lists the tracks of a batch in the order they were queued, though they arrive as the window sorts them', () => {
    // The window's list has what is in the queue first, and the newest
    // finished behind. An album's tracks keep their places all the same.
    state.jobs = [soulhack(3, 'queued'), job(9, 'queued'), soulhack(1, 'done', { finishedAt: 30 }), soulhack(2, 'done', { finishedAt: 20 })];
    const html = queue();
    const at = places(html, [nameLine, row(1), row(2), row(3), row(9)]);
    expect(at.every((place) => place !== -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('lists a track that is alone in its batch as a row of its own', () => {
    state.jobs = [soulhack(1, 'done')];
    const html = queue();
    expect(html).toContain(row(1));
    expect(html).not.toContain('aria-expanded');
    expect(html).toContain('Recent (1)');
  });

  it('names a batch with no name of its own under a plain word, the line under saying whose it is', () => {
    const unnamed = batch('unnamed', null);
    state.jobs = [unnamed(1, 'done'), unnamed(2, 'done')];
    const html = queue();
    expect(html).toContain('Untitled');
    expect(html).toContain('Forss · 2003 · All 2 downloaded');
  });

  it('says who made it and when only of the tracks of one album: a playlist’s tracks are each their own', () => {
    const first = { title: 'Track 1', artist: 'Forss', album: 'Journey in Rewind', albumArtist: '', trackNumber: null, year: 2019, genre: '' };
    const second = { title: 'Track 2', artist: 'Someone Else', album: 'Another Album', albumArtist: '', trackNumber: null, year: 2021, genre: '' };
    const playlist = batch('mix', 'Road trip');
    state.jobs = [playlist(1, 'done', { track: first }), playlist(2, 'done', { track: second })];
    const html = queue();
    expect(html).toContain('Road trip');
    expect(html).toContain('All 2 downloaded');
    expect(html).not.toContain('2019');
    expect(html).not.toContain('2021');
  });
});

describe('the name line of a batch', () => {
  // Its buttons are told from the rows' by naming the batch, as a reader of
  // the screen alone needs to hear what each is for.

  it('offers every missed track again at once, and the active ones cancelled', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'failed'), soulhack(3, 'cancelled'), soulhack(4, 'queued')];
    const html = queue();
    expect(html.match(/Try again \(2\)/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Cancel the download of Soulhack"');
    // A batch in the queue is not taken off the list: cancelled first.
    expect(html).not.toContain('Remove Soulhack from the list');
    // How much is downloaded, on a bar: one track of four, as the missed ones
    // count for nothing. Said in words for whoever cannot see it.
    expect(html).toContain('aria-valuenow="0.25"');
    expect(html).toContain('aria-label="Soulhack: 1 of 4 downloaded · 2 to try again · 1 waiting"');
    // One being downloaded counts by how far it is, and not as a whole track:
    // one and a half of four, where tracks done over tracks there are is a
    // quarter still.
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'failed'), soulhack(3, 'cancelled'), soulhack(4, 'downloading', { progress: 0.5 })];
    expect(queue()).toContain('aria-valuenow="0.375"');
  });

  it('offers nothing to try again, and no bar, once every track is downloaded', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'done')];
    const html = queue();
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('progressbar');
    // Folded, its rows are not drawn: the name line's button is the only way off the list.
    expect(html.match(/aria-label="Remove from list"/g)).toBeNull();
    expect(html.match(/Remove Soulhack from the list/g)).toHaveLength(1);
  });

  it('takes the whole batch off the list once none of its tracks is in the queue', () => {
    state.jobs = [soulhack(1, 'done'), soulhack(2, 'cancelled')];
    const html = queue();
    // Open, as a track was missed: each row keeps its own button beside the name line's.
    expect(html).toContain('Remove Soulhack from the list');
    expect(html).not.toContain('Cancel the download of Soulhack');
    expect(html.match(/aria-label="Remove from list"/g)).toHaveLength(2);
  });
});

describe('removing downloads from the list', () => {
  const dialog = (removal: QueueEntry | null) => drawn(createElement(RemoveDialog, { removal, onClose: () => undefined }));
  const ofJobs = (...jobs: Job[]) => groupJobs(jobs)[0] ?? null;

  it('asks of one download as before, offering to delete its file', () => {
    const html = dialog(ofJobs(job(1, 'done')));
    expect(html).toContain('Remove this download from the list?');
    expect(html).toContain(row(1));
    expect(html).toContain('Also delete the file from the music folder');
    expect(html).toContain('Keep it');
    // A file a player took away, one that is gone, and one never downloaded:
    // none of them is Ritsu's to delete.
    expect(dialog(ofJobs(job(1, 'done', { fileLocation: 'moved' })))).not.toContain('Also delete');
    expect(dialog(ofJobs(job(1, 'done', { fileLocation: 'missing' })))).not.toContain('Also delete');
    expect(dialog(ofJobs(job(1, 'failed')))).not.toContain('Also delete');
  });

  it('offers to delete the file a failed track kept, as Ritsu filed that too', () => {
    const html = dialog(ofJobs(job(1, 'failed', { filePath: 'Forss/Soulhack/01 - Track 1.mp3' })));
    expect(html).toContain('Also delete the file from the music folder');
  });

  it('asks of a batch by its name, offering to delete as many files as are Ritsu’s to delete', () => {
    const html = dialog(ofJobs(soulhack(1, 'done'), soulhack(2, 'done')));
    expect(html).toContain('Remove these 2 downloads from the list?');
    expect(html).toContain('Soulhack');
    expect(html).toContain('Also delete the 2 files from the music folder');
    expect(html).toContain('Keep them');
    // One whose file the player has, and one that never got one: nothing to offer.
    const none = dialog(ofJobs(soulhack(1, 'done', { fileLocation: 'moved' }), soulhack(2, 'failed')));
    expect(none).toContain('Remove these 2 downloads from the list?');
    expect(none).not.toContain('Also delete');
    // One downloaded and in the folder, and one that never got one: one file to offer.
    const one = dialog(ofJobs(soulhack(1, 'done'), soulhack(2, 'failed')));
    expect(one.match(/Also delete the file from the music folder/g)).toHaveLength(1);
    expect(one).not.toContain('2 files');
  });

  it('shows nothing while closed', () => {
    expect(dialog(null)).not.toContain('role="dialog"');
  });
});

describe('YouTube slow-mode waiting and bot-check recovery in the queue', () => {
  it('shows the slow-mode countdown on a queued job and offers YouTube setup on a bot-check failure', () => {
    state.jobs = [
      job(1, 'queued', { url: 'https://youtu.be/abc', waitSec: 14 }),
      job(2, 'failed', {
        url: 'https://youtu.be/def',
        error: 'YouTube asked to confirm this network is not a bot.',
      }),
      job(3, 'failed', {
        url: 'https://soundcloud.com/forss/gone',
        error: 'SoundCloud refused this request (403).',
      }),
    ];
    const html = queue();
    expect(html).toContain('Slowing down for YouTube · 14s left');
    expect(html.match(/YouTube setup/g)).toHaveLength(1);
  });
});

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent } from 'react';
import {
  ArrowClockwise20Regular,
  ArrowDownload20Regular,
  CheckmarkCircle16Filled,
  DismissCircle16Filled,
  Open20Regular,
  Search20Regular,
} from '@fluentui/react-icons';
import {
  Body1,
  Button,
  Caption1,
  Checkbox,
  Field,
  FluentProvider,
  Input,
  ProgressBar,
  Spinner,
  Subtitle2,
  makeStyles,
  mergeClasses,
  shorthands,
} from '@fluentui/react-components';
import { buildTheme, type ColorMode } from '@ritsu/ui-theme';
import {
  describeJob,
  isActive,
  trackLabel,
  type EnqueueItem,
  type Job,
  type ProbeResult,
  type TrackMeta,
} from '@ritsu/protocol';

import { extension } from '../shared/browser';
import { RitsuConnection, RitsuError, toRitsuError } from '../shared/native';
import { classifyLink, looksLikeLink, pageKey } from '../shared/youtube';
import { downloadsOf, settledView, singleAlbum, tagsOf, videoOf } from './page';
import { ProbeCache } from './probeCache';

type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;
type PlaylistProbe = Extract<ProbeResult, { kind: 'playlist' }>;

type Paste = { kind: 'paste' };
type Saved = { kind: 'saved'; job: Job };

type State =
  | { kind: 'loading'; message: string }
  | Paste
  /**
   * Ready to download. While `checking`, the form came from what the app
   * said last time and the app has not said yet whether this video is
   * already waiting or in the library; the button waits for that.
   */
  | {
      kind: 'form';
      probe: TrackProbe;
      track: TrackMeta;
      single: boolean;
      checking: boolean;
      /** Where "Back" leads: to the paste box, or to the page the form was opened from. */
      back: Paste | Saved;
    }
  /** A playlist, with the downloads the app already has for its entries. */
  | { kind: 'playlist'; probe: PlaylistProbe; known: Job[] }
  | { kind: 'working'; jobs: Job[] }
  | Saved
  | { kind: 'error'; error: RitsuError };

const useStyles = makeStyles({
  // The popup is at least this tall, and the theme paints all of it.
  page: { display: 'flex', flexDirection: 'column', minHeight: '220px', maxHeight: '560px', color: 'inherit' },
  header: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    ...shorthands.gap('8px'),
    ...shorthands.padding('10px', '16px', '8px'),
  },
  logo: { width: '18px', height: '18px' },
  title: { fontSize: '13px', fontWeight: 600, flex: '1' },
  body: { overflowY: 'auto', ...shorthands.padding('4px', '16px', '16px') },
  center: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    flexShrink: 0,
    ...shorthands.gap('10px'),
    ...shorthands.padding('28px', '20px'),
    textAlign: 'center',
  },
  video: { display: 'flex', ...shorthands.gap('12px'), alignItems: 'center', minWidth: 0 },
  thumb: {
    width: '128px',
    aspectRatio: '16 / 9',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '6px',
    backgroundColor: 'rgba(128, 128, 128, 0.2)',
  },
  videoTitle: { fontSize: '13px', fontWeight: 600, overflowWrap: 'anywhere' },
  saved: { display: 'flex', alignItems: 'center', flexShrink: 0, ...shorthands.gap('6px'), fontWeight: 600 },
  path: { display: 'block', marginTop: '12px', overflowWrap: 'anywhere' },
  fields: { display: 'grid', gridTemplateColumns: '1fr 1fr', ...shorthands.gap('8px', '10px'), marginTop: '12px' },
  wide: { gridColumn: '1 / -1' },
  stack: { display: 'flex', flexDirection: 'column', ...shorthands.gap('2px') },
  entries: {
    maxHeight: '240px',
    overflowY: 'auto',
    marginTop: '10px',
    borderRadius: '6px',
    ...shorthands.padding('6px', '10px'),
    backgroundColor: 'rgba(128, 128, 128, 0.12)',
  },
  entry: { display: 'flex', ...shorthands.gap('8px'), ...shorthands.padding('3px', '0'), fontSize: '12px' },
  entryIndex: { width: '18px', flexShrink: 0, display: 'flex', justifyContent: 'center', alignItems: 'center' },
  entryTitle: { flex: '1', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  actions: { display: 'flex', flexShrink: 0, ...shorthands.gap('8px'), ...shorthands.padding('12px', '16px', '14px') },
  grow: { flex: '1' },
  muted: { color: 'var(--muted)' },
  status: { display: 'flex', flexShrink: 0, width: '20px', justifyContent: 'center' },
  ok: { color: '#6bbe45' },
  failed: { color: '#e81123' },
  waiting: { color: 'var(--muted)' },
  job: { display: 'flex', ...shorthands.gap('12px'), alignItems: 'center', ...shorthands.padding('10px', '0') },
  jobBody: { flex: '1', minWidth: 0 },
  jobTitle: { fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

function count(s: string): number | null {
  const value = Number.parseInt(s.trim(), 10);
  return s.trim() && Number.isFinite(value) ? Math.min(9999, Math.max(0, value)) : null;
}

/** The tags of the video, compact enough for a popup. */
function TrackFields({
  value,
  single,
  onChange,
  onSingleChange,
}: {
  value: TrackMeta;
  single: boolean;
  onChange: (track: TrackMeta) => void;
  onSingleChange: (single: boolean) => void;
}) {
  const styles = useStyles();
  const text = (field: 'title' | 'artist' | 'album') => (
    _event: ChangeEvent<HTMLInputElement>,
    data: { value: string },
  ) => onChange({ ...value, [field]: data.value });

  return (
    <div className={styles.fields}>
      <Field
        className={styles.wide}
        size="small"
        label="Title"
        required
        validationState={value.title.trim() ? 'none' : 'error'}
      >
        <Input size="small" value={value.title} onChange={text('title')} />
      </Field>
      <Field
        className={styles.wide}
        size="small"
        label="Artist"
        required
        validationState={value.artist.trim() ? 'none' : 'error'}
      >
        <Input size="small" value={value.artist} onChange={text('artist')} />
      </Field>
      <Field className={styles.wide} size="small" label="Album">
        {/* A single's album follows its title, so there is nothing to type. */}
        <Input
          size="small"
          value={single ? singleAlbum(value.title) : value.album}
          onChange={text('album')}
          disabled={single}
        />
      </Field>
      <Field size="small" label="Track #">
        <Input
          size="small"
          type="number"
          min={0}
          max={9999}
          value={value.trackNumber === null ? '' : String(value.trackNumber)}
          onChange={(_, data) => onChange({ ...value, trackNumber: count(data.value) })}
        />
      </Field>
      <Field size="small" label="Year">
        <Input
          size="small"
          type="number"
          min={0}
          max={9999}
          value={value.year === null ? '' : String(value.year)}
          onChange={(_, data) => onChange({ ...value, year: count(data.value) })}
        />
      </Field>
      <Checkbox
        className={styles.wide}
        size="medium"
        label="Single"
        title="Files the track under its own title, as “Title (Single)”"
        checked={single}
        // The checkbox is never "mixed"; anything but checked is off.
        onChange={(_, data) => onSingleChange(data.checked === true)}
      />
    </div>
  );
}

function StatusIcon({ job }: { job: Job }) {
  const styles = useStyles();
  if (job.status === 'done') {
    return <CheckmarkCircle16Filled className={styles.ok} />;
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    return <DismissCircle16Filled className={job.status === 'failed' ? styles.failed : styles.waiting} />;
  }
  return <Spinner size="tiny" />;
}

/** What became of the jobs this popup follows. */
function Working({ jobs, onCancel }: { jobs: Job[]; onCancel: (job: Job) => void }) {
  const styles = useStyles();
  const finished = jobs.filter((job) => !isActive(job.status)).length;
  const current = jobs.find((job) => isActive(job.status)) ?? jobs[0];

  return (
    <>
      <div className={styles.body}>
        {jobs.length > 1 && (
          <Caption1 className={styles.muted}>
            {finished} of {jobs.length} finished
          </Caption1>
        )}
        {current && (
          <div className={styles.job}>
            <span className={styles.status}>
              <StatusIcon job={current} />
            </span>
            <div className={styles.jobBody}>
              <div className={styles.jobTitle} title={trackLabel(current.track.artist, current.track.title)}>
                {jobs.length > 1 ? trackLabel(current.track.artist, current.track.title) : current.track.title}
              </div>
              <Caption1 className={styles.muted}>{describeJob(current)}</Caption1>
              {(current.status === 'downloading' || current.status === 'probing') && (
                <ProgressBar
                  thickness="medium"
                  value={current.status === 'downloading' ? current.progress : undefined}
                />
              )}
            </div>
          </div>
        )}
      </div>
      <div className={styles.actions}>
        {jobs.some((job) => isActive(job.status)) && (
          <Button appearance="secondary" size="small" onClick={() => onCancel(current!)}>
            Cancel
          </Button>
        )}
        {jobs.every((job) => job.status === 'done') && (
          <Body1 className={mergeClasses(styles.grow, styles.ok)}>Saved to your music folder</Body1>
        )}
      </div>
    </>
  );
}

/** A video the app has in the library already. */
function SavedView({ job, onEdit, onDownloadAgain }: { job: Job; onEdit: () => void; onDownloadAgain: () => void }) {
  const styles = useStyles();
  return (
    <>
      <div className={styles.body}>
        <div className={styles.video}>
          {job.thumbnail ? (
            <img src={job.thumbnail} alt="" className={styles.thumb} />
          ) : (
            <div className={styles.thumb} />
          )}
          <div>
            <Caption1 className={mergeClasses(styles.ok, styles.saved)}>
              <CheckmarkCircle16Filled />
              Already in your library
            </Caption1>
            <div className={styles.videoTitle}>{job.track.title}</div>
            <Caption1 className={styles.muted}>
              {[job.track.artist, job.track.album || job.track.year].filter(Boolean).join('  ·  ')}
            </Caption1>
          </div>
        </div>
        {job.filePath && (
          <Caption1 className={mergeClasses(styles.muted, styles.path)}>Saved to {job.filePath}</Caption1>
        )}
      </div>
      <div className={styles.actions}>
        <Button appearance="secondary" size="small" onClick={onEdit}>
          Edit…
        </Button>
        <Button
          appearance="primary"
          className={styles.grow}
          size="small"
          icon={<ArrowDownload20Regular />}
          onClick={onDownloadAgain}
        >
          Download again
        </Button>
      </div>
    </>
  );
}

export function App() {
  const styles = useStyles();
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [accent, setAccent] = useState<string | null>(null);
  const [state, setState] = useState<State>({ kind: 'loading', message: 'Connecting to Ritsu…' });
  // Kept in refs: the connection is created once and outlives renders, and
  // `generation` tells which request for a page is the current one.
  const connection = useRef<RitsuConnection | null>(null);
  const generation = useRef(0);
  const cache = useMemo(() => new ProbeCache(extension.storage.session), []);

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const change = (event: MediaQueryListEvent) => setDark(event.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);

  // Fluent's own `muted` texts read the theme; the few custom ones read this.
  const mode: ColorMode = dark ? 'dark' : 'light';
  const theme = useMemo(() => buildTheme(mode, accent), [mode, accent]);
  const rootStyle = { '--muted': dark ? 'rgba(255,255,255,0.62)' : 'rgba(0,0,0,0.62)' } as CSSProperties;

  const fail = (error: unknown) => setState({ kind: 'error', error: toRitsuError(error) });

  /** What the app already has for these links; nothing when it cannot say. */
  const askHistory = async (urls: string[]): Promise<Job[]> => {
    try {
      return await connection.current!.history(urls);
    } catch {
      // An app that does not know the request yet only costs what it could
      // have said; one that cannot be reached is reported by the disconnect.
      return [];
    }
  };

  /** Asks the app what a link is, and keeps the answer for the next opening. */
  const lookUp = async (link: string, mine: number): Promise<ProbeResult | null> => {
    let probe: ProbeResult;
    try {
      probe = await connection.current!.probe(link);
    } catch (error) {
      if (mine === generation.current) {
        fail(error);
      }
      return null;
    }
    if (mine !== generation.current) {
      return null;
    }
    await cache.write(pageKey(link), probe);
    return mine === generation.current ? probe : null;
  };

  /**
   * Shows a page. What the app already knows about it comes first, then what
   * it said last time; only a page never seen before is looked up afresh.
   * `again` skips what was said last time.
   */
  const open = async (link: string, { again = false } = {}) => {
    const mine = ++generation.current;
    const cached = again ? null : await cache.read(pageKey(link));
    if (mine !== generation.current) {
      return;
    }
    if (cached?.kind === 'track') {
      setState({
        kind: 'form',
        probe: cached,
        track: cached.track,
        single: false,
        checking: true,
        back: { kind: 'paste' },
      });
    } else if (cached) {
      setState({ kind: 'playlist', probe: cached, known: [] });
    } else {
      setState({ kind: 'loading', message: 'Looking up the video…' });
    }

    // A video being downloaded right now, or already in the library, is
    // shown as that; its tags need no lookup.
    const settled = settledView(await askHistory([link]));
    if (mine !== generation.current) {
      return;
    }
    if (settled) {
      setState(settled);
      return;
    }
    const probe = cached ?? (await lookUp(link, mine));
    if (!probe || mine !== generation.current) {
      return;
    }
    if (probe.kind === 'track') {
      // Whatever the user typed into the cached form meanwhile is kept.
      setState((current) =>
        current.kind === 'form' && current.probe.url === probe.url
          ? { ...current, checking: false }
          : { kind: 'form', probe, track: probe.track, single: false, checking: false, back: { kind: 'paste' } },
      );
      return;
    }
    const known = await askHistory(probe.entries.map((entry) => entry.url));
    if (mine !== generation.current) {
      return;
    }
    setState((current) =>
      current.kind === 'playlist' && current.probe.url === probe.url
        ? { ...current, known }
        : { kind: 'playlist', probe, known },
    );
  };

  /** Shows another page, so that nothing still loading for this one arrives later. */
  const leave = (next: State) => {
    generation.current += 1;
    setState(next);
  };

  useEffect(() => {
    const mine = ++generation.current;
    (async () => {
      let opened: RitsuConnection;
      try {
        const [tab] = await extension.tabs.query({ active: true, currentWindow: true });
        if (mine !== generation.current) {
          return;
        }
        const link = tab?.url && classifyLink(tab.url) !== 'other' ? tab.url : null;
        opened = RitsuConnection.open(
          (jobs) =>
            setState((current) =>
              current.kind === 'working'
                ? {
                    kind: 'working',
                    jobs: current.jobs.map((job) => jobs.find((update) => update.id === job.id) ?? job),
                  }
                : current,
            ),
          (error) => {
            // The connection is gone, and with it whatever was still loading.
            generation.current += 1;
            setState((current) => (current.kind === 'error' ? current : { kind: 'error', error }));
          },
        );
        if (mine !== generation.current) {
          opened.close();
          return;
        }
        connection.current = opened;
        const pong = await opened.ping();
        if (mine !== generation.current) {
          return;
        }
        setAccent(pong.accent);
        if (link) {
          await open(link);
        } else {
          setState({ kind: 'paste' });
        }
      } catch (error) {
        if (mine === generation.current) {
          fail(error);
        }
      }
    })();
    return () => {
      generation.current += 1;
      connection.current?.close();
      connection.current = null;
    };
    // Runs once per popup: the connection is made here and nowhere else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const download = async (items: EnqueueItem[]) => {
    generation.current += 1;
    setState({ kind: 'loading', message: 'Adding to the queue…' });
    try {
      setState({ kind: 'working', jobs: await connection.current!.enqueue(items) });
    } catch (error) {
      fail(error);
    }
  };

  const cancel = async (job: Job) => {
    try {
      const updated = await connection.current!.cancel(job.id);
      setState((current) =>
        current.kind === 'working'
          ? { kind: 'working', jobs: current.jobs.map((other) => (other.id === updated.id ? updated : other)) }
          : current,
      );
    } catch (error) {
      fail(error);
    }
  };

  const openApp = async () => {
    try {
      await connection.current?.show();
    } catch {
      // A failure here is followed by the disconnect notice.
    }
  };

  const canOpenApp = state.kind !== 'error' || state.error.code !== 'host_unreachable';

  return (
    <FluentProvider theme={theme} style={rootStyle}>
      <div className={styles.page}>
        <header className={styles.header}>
          <img src="/icons/32.png" alt="" className={styles.logo} />
          <span className={styles.title}>Ritsu</span>
          {canOpenApp && (
            <Button
              appearance="subtle"
              size="small"
              icon={<Open20Regular />}
              onClick={() => void openApp()}
            >
              Open Ritsu
            </Button>
          )}
        </header>

        {state.kind === 'loading' && (
          <div className={styles.center}>
            <Spinner size="small" label={state.message} />
          </div>
        )}

        {state.kind === 'paste' && (
          <PasteView onLookUp={(link) => void open(link.trim())} />
        )}

        {state.kind === 'form' && (
          <>
            <div className={styles.body}>
              <div className={styles.video}>
                {state.probe.thumbnail ? (
                  <img src={state.probe.thumbnail} alt="" className={styles.thumb} />
                ) : (
                  <div className={styles.thumb} />
                )}
                <div>
                  <div className={styles.videoTitle}>{state.probe.title}</div>
                  <Caption1 className={styles.muted}>
                    {[state.probe.channel, state.probe.durationSec ? `${Math.round(state.probe.durationSec / 60)} min` : '']
                      .filter(Boolean)
                      .join('  ·  ')}
                  </Caption1>
                </div>
              </div>
              <TrackFields
                value={state.track}
                single={state.single}
                onChange={(track) => setState({ ...state, track })}
                onSingleChange={(single) => setState({ ...state, single })}
              />
            </div>
            <div className={styles.actions}>
              <Button
                appearance="subtle"
                size="small"
                icon={<ArrowClockwise20Regular />}
                title="Ask the app again what this video is"
                aria-label="Look the video up again"
                onClick={() => void open(state.probe.url, { again: true })}
              />
              <Button appearance="secondary" size="small" onClick={() => leave(state.back)}>
                Back
              </Button>
              <Button
                appearance="primary"
                className={styles.grow}
                icon={state.checking ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
                disabled={state.checking || !state.track.title.trim() || !state.track.artist.trim()}
                onClick={() =>
                  void download([
                    {
                      url: state.probe.url,
                      track: tagsOf(state.track, state.single),
                      title: state.probe.title,
                      thumbnail: state.probe.thumbnail,
                      durationSec: state.probe.durationSec,
                    },
                  ])
                }
              >
                Download MP3
              </Button>
            </div>
          </>
        )}

        {state.kind === 'playlist' && (
          <>
            <PlaylistBody probe={state.probe} known={state.known} />
            <div className={styles.actions}>
              <Button appearance="secondary" size="small" onClick={() => leave({ kind: 'paste' })}>
                Back
              </Button>
              <Button
                appearance="primary"
                className={styles.grow}
                icon={<ArrowDownload20Regular />}
                onClick={() =>
                  void download(
                    state.probe.entries.map((entry) => ({
                      url: entry.url,
                      track: null,
                      title: entry.title,
                      durationSec: entry.durationSec,
                    })),
                  )
                }
              >
                Download all {state.probe.entries.length}
              </Button>
            </div>
          </>
        )}

        {state.kind === 'working' && <Working jobs={state.jobs} onCancel={(job) => void cancel(job)} />}

        {state.kind === 'saved' && (
          <SavedView
            job={state.job}
            onEdit={() =>
              leave({
                kind: 'form',
                probe: videoOf(state.job),
                track: state.job.track,
                single: false,
                checking: false,
                back: state,
              })
            }
            onDownloadAgain={() =>
              void download([
                {
                  url: state.job.url,
                  track: state.job.track,
                  title: state.job.title,
                  thumbnail: state.job.thumbnail,
                  durationSec: state.job.durationSec,
                },
              ])
            }
          />
        )}

        {state.kind === 'error' && (
          <div className={styles.center}>
            <DismissCircle16Filled className={styles.failed} fontSize="28px" />
            <Body1>{state.error.message}</Body1>
            {state.error.code === 'engine_missing' && (
              <Caption1 className={styles.muted}>Ritsu is downloading its engine. Give it a moment.</Caption1>
            )}
            <Button appearance="secondary" size="small" onClick={() => leave({ kind: 'paste' })}>
              Try another link
            </Button>
          </div>
        )}
      </div>
    </FluentProvider>
  );
}

/** A playlist, marking the entries the app already has. */
function PlaylistBody({ probe, known }: { probe: PlaylistProbe; known: Job[] }) {
  const styles = useStyles();
  const downloads = downloadsOf(probe.entries, known);
  const saved = probe.entries.filter((entry) => downloads.get(entry.url)?.status === 'done').length;

  return (
    <div className={styles.body}>
      <div className={styles.stack}>
        <Subtitle2>{probe.title}</Subtitle2>
        <Caption1 className={styles.muted}>
          {probe.count} videos{probe.truncated ? ` (the first ${probe.entries.length} are shown)` : ''}. Each one is
          tagged from its own metadata.
        </Caption1>
        {saved > 0 && (
          <Caption1 className={styles.muted}>
            {saved === 1 ? 'One of them is already' : saved === probe.entries.length ? 'All of them are already' : `${saved} of them are already`}{' '}
            in your library.
          </Caption1>
        )}
      </div>
      <div className={styles.entries}>
        {probe.entries.map((entry, index) => {
          const download = downloads.get(entry.url);
          return (
            <div key={`${entry.url}-${index}`} className={styles.entry}>
              <span
                className={mergeClasses(download ? undefined : styles.muted, styles.entryIndex)}
                title={download ? describeJob(download) : undefined}
              >
                {download ? <StatusIcon job={download} /> : index + 1}
              </span>
              <span className={styles.entryTitle} title={entry.title}>
                {entry.title}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PasteView({ onLookUp }: { onLookUp: (link: string) => void }) {
  const styles = useStyles();
  const [link, setLink] = useState('');
  return (
    <div className={styles.body}>
      <Body1>
        Open a YouTube video or playlist in this tab, or paste a link:
      </Body1>
      <div className={styles.job} style={{ paddingLeft: 0 }}>
        <Input
          className={styles.grow}
          size="small"
          contentBefore={<Search20Regular />}
          placeholder="https://www.youtube.com/watch?v=…"
          aria-label="YouTube link"
          value={link}
          onChange={(_, data) => setLink(data.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && looksLikeLink(link)) {
              onLookUp(link.trim());
            }
          }}
        />
        <Button
          appearance="primary"
          size="small"
          disabled={!looksLikeLink(link)}
          onClick={() => onLookUp(link.trim())}
        >
          Look up
        </Button>
      </div>
    </div>
  );
}

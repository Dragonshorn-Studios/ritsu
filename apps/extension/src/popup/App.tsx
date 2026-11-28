import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent } from 'react';
import {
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
import { classifyLink, looksLikeLink } from '../shared/youtube';

type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;
type PlaylistProbe = Extract<ProbeResult, { kind: 'playlist' }>;

type State =
  | { kind: 'loading'; message: string }
  /** The active tab is not a YouTube page: offer to paste a link. */
  | { kind: 'paste' }
  | { kind: 'form'; probe: TrackProbe; track: TrackMeta }
  | { kind: 'playlist'; probe: PlaylistProbe }
  | { kind: 'working'; jobs: Job[] }
  | { kind: 'error'; error: RitsuError };

const useStyles = makeStyles({
  page: { display: 'flex', flexDirection: 'column', maxHeight: '560px', color: 'inherit' },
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
  video: { display: 'flex', ...shorthands.gap('12px'), alignItems: 'center', minWidth: '0' },
  thumb: {
    width: '128px',
    aspectRatio: '16 / 9',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '6px',
    backgroundColor: 'rgba(128, 128, 128, 0.2)',
  },
  videoTitle: { fontSize: '13px', fontWeight: 600, overflowWrap: 'anywhere' },
  fields: { display: 'grid', gridTemplateColumns: '1fr 1fr', ...shorthands.gap('8px', '10px'), marginTop: '12px' },
  wide: { gridColumn: '1 / -1' },
  entries: {
    maxHeight: '240px',
    overflowY: 'auto',
    borderRadius: '6px',
    ...shorthands.padding('6px', '10px'),
    backgroundColor: 'rgba(128, 128, 128, 0.12)',
  },
  entry: { display: 'flex', ...shorthands.gap('8px'), ...shorthands.padding('3px', '0'), fontSize: '12px' },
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
function TrackFields({ value, onChange }: { value: TrackMeta; onChange: (track: TrackMeta) => void }) {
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
        <Input size="small" value={value.album} onChange={text('album')} />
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

/** What became of the jobs this popup started. */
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

export function App() {
  const styles = useStyles();
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [accent, setAccent] = useState<string | null>(null);
  const [state, setState] = useState<State>({ kind: 'loading', message: 'Connecting to Ritsu…' });
  // Kept in a ref: the connection is created once and outlives renders.
  const connection = useRef<RitsuConnection | null>(null);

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

  const lookup = async (link: string) => {
    setState({ kind: 'loading', message: 'Looking up the video…' });
    try {
      const probe = await connection.current!.probe(link);
      setState(
        probe.kind === 'track'
          ? { kind: 'form', probe, track: probe.track }
          : { kind: 'playlist', probe },
      );
    } catch (error) {
      fail(error);
    }
  };

  useEffect(() => {
    let disposed = false;
    (async () => {
      let opened: RitsuConnection;
      try {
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
            if (!disposed) {
              setState((current) => (current.kind === 'error' ? current : { kind: 'error', error }));
            }
          },
        );
      } catch (error) {
        if (!disposed) {
          fail(error);
        }
        return;
      }
      if (disposed) {
        opened.close();
        return;
      }
      connection.current = opened;
      try {
        const pong = await opened.ping();
        if (!disposed) {
          setAccent(pong.accent);
        }
        const [tab] = await extension.tabs.query({ active: true, currentWindow: true });
        if (disposed) {
          return;
        }
        const link = tab?.url && classifyLink(tab.url) !== 'other' ? tab.url : null;
        if (link) {
          await lookup(link);
        } else {
          setState({ kind: 'paste' });
        }
      } catch (error) {
        if (!disposed) {
          fail(error);
        }
      }
    })();
    return () => {
      disposed = true;
      connection.current?.close();
      connection.current = null;
    };
    // Runs once per popup: the connection is made here and nowhere else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const download = async (items: EnqueueItem[]) => {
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

        {state.kind === 'paste' && <PasteView onLookUp={(link) => void lookup(link)} />}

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
                onChange={(track) => setState({ ...state, track })}
              />
            </div>
            <div className={styles.actions}>
              <Button appearance="secondary" size="small" onClick={() => setState({ kind: 'paste' })}>
                Back
              </Button>
              <Button
                appearance="primary"
                className={styles.grow}
                icon={<ArrowDownload20Regular />}
                disabled={!state.track.title.trim() || !state.track.artist.trim()}
                onClick={() =>
                  void download([
                    {
                      url: state.probe.url,
                      track: state.track,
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
            <div className={styles.body}>
              <Subtitle2>{state.probe.title}</Subtitle2>
              <Caption1 className={styles.muted}>
                {state.probe.count} videos
                {state.probe.truncated ? ` (the first ${state.probe.entries.length} are shown)` : ''}. Each one
                is tagged from its own metadata.
              </Caption1>
              <div className={styles.entries}>
                {state.probe.entries.map((entry, index) => (
                  <div key={`${entry.url}-${index}`} className={styles.entry}>
                    <span className={styles.muted}>{index + 1}</span>
                    <span className={styles.entryTitle} title={entry.title}>
                      {entry.title}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div className={styles.actions}>
              <Button appearance="secondary" size="small" onClick={() => setState({ kind: 'paste' })}>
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

        {state.kind === 'error' && (
          <div className={styles.center}>
            <DismissCircle16Filled className={styles.failed} fontSize="28px" />
            <Body1>{state.error.message}</Body1>
            {state.error.code === 'engine_missing' && (
              <Caption1 className={styles.muted}>Ritsu is downloading its engine. Give it a moment.</Caption1>
            )}
            <Button appearance="secondary" size="small" onClick={() => setState({ kind: 'paste' })}>
              Try another link
            </Button>
          </div>
        )}
      </div>
    </FluentProvider>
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

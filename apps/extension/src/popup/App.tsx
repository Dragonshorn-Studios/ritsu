import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent } from 'react';
import {
  ArrowClockwise20Regular,
  ArrowDownload20Regular,
  ArrowRepeatAll20Regular,
  CheckmarkCircle16Filled,
  DismissCircle16Filled,
  Info16Regular,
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
  tokens,
} from '@fluentui/react-components';
import { buildTheme, type ColorMode } from '@ritsu/ui-theme';
import {
  ARTISTS_HINT,
  availableEntries,
  SET_BESIDE,
  countOf,
  describeDownload,
  describeJob,
  entryTrack,
  isUnmatchedSkipped,
  offeredEntries,
  trackLabel,
  trackWord,
  UNMATCHED_SKIPPED,
  hasArtists,
  incompleteTrack,
  isActive,
  playlistChoice,
  playlistSummary,
  setWord,
  tailOf,
  tooOldFor,
  withBatch,
  type AlbumRelease,
  type BatchTags,
  type CoverHint,
  type CoverMark,
  type EnqueueItem,
  type Job,
  type OriginalArtistCandidate,
  type PlacedCount,
  type PlaylistEntry,
  type PlaylistInfo,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';

import { extension } from '../shared/browser';
import { RitsuConnection, RitsuError, toRitsuError } from '../shared/native';
import { classifyLink, looksLikeLink, pageKey } from '../shared/links';
import { CoverFields } from './CoverFields';
import { LookupFields, type LookupSource } from './LookupFields';
import { AlbumLookup, type AlbumLookupSource } from './AlbumLookup';
import {
  after,
  againOf,
  downloadsOf,
  editOf,
  formItems,
  historyOf,
  justVideo,
  openPage,
  reviewDownload,
  reviewOf,
  singleAlbum,
  thumbnailsAgain,
  withAlbum,
  withMatch,
  withMatchedOnly,
  type Download,
  type Form,
  type PageSource,
  type PageState,
  type Playlist,
} from './page';
import { ProbeCache } from './probeCache';

type State = PageState | { kind: 'error'; error: RitsuError };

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
  track: { display: 'flex', ...shorthands.gap('12px'), alignItems: 'center', minWidth: 0 },
  thumb: {
    width: '128px',
    aspectRatio: '16 / 9',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '6px',
    backgroundColor: 'rgba(128, 128, 128, 0.2)',
  },
  // SoundCloud's picture is the track's artwork, which is square where a
  // video's thumbnail is wide.
  artwork: { aspectRatio: '1 / 1' },
  // The album cover a lookup found, square too, with the way back to the
  // track's own picture under it.
  albumCover: { aspectRatio: '1 / 1' },
  albumCoverColumn: { display: 'flex', flexDirection: 'column', flexShrink: 0, ...shorthands.gap('4px') },
  // The album cover beside a review's name: smaller than a form's, to leave the list its room.
  reviewCover: {
    width: '64px',
    aspectRatio: '1 / 1',
    objectFit: 'cover',
    borderRadius: '6px',
    backgroundColor: 'rgba(128, 128, 128, 0.2)',
  },
  // A review's name over its summary, each on a line of its own.
  reviewText: { display: 'flex', flexDirection: 'column', minWidth: '0' },
  videoTitle: { fontSize: '13px', fontWeight: 600, overflowWrap: 'anywhere' },
  // A playlist the track's link named, offered beside the track.
  playlist: { display: 'flex', ...shorthands.gap('10px'), alignItems: 'center', marginTop: '12px', minWidth: 0 },
  saved: { display: 'flex', alignItems: 'center', flexShrink: 0, ...shorthands.gap('6px'), fontWeight: 600 },
  // Says a track is someone else's song, at a glance.
  coverChip: {
    display: 'inline-flex',
    alignItems: 'center',
    ...shorthands.gap('4px'),
    flexShrink: 0,
    height: '20px',
    ...shorthands.padding('0', '8px'),
    borderRadius: '10px',
    backgroundColor: tokens.colorBrandBackground2,
    color: tokens.colorBrandForeground1,
    fontSize: '12px',
    fontWeight: tokens.fontWeightSemibold,
    lineHeight: '20px',
    whiteSpace: 'nowrap',
  },
  // Where the word would crowd out what the chip sits beside: the icon alone.
  coverChipCompact: { width: '20px', ...shorthands.padding('0'), justifyContent: 'center' },
  coverNote: { display: 'flex', alignItems: 'center', ...shorthands.gap('6px'), marginTop: '4px' },
  path: { display: 'block', marginTop: '12px', overflowWrap: 'anywhere' },
  fields: { display: 'grid', gridTemplateColumns: '1fr 1fr', ...shorthands.gap('8px', '10px'), marginTop: '12px' },
  wide: { gridColumn: '1 / -1' },
  stack: { display: 'flex', flexDirection: 'column', ...shorthands.gap('2px') },
  batch: { display: 'grid', gridTemplateColumns: '3fr 1fr', columnGap: '8px', rowGap: '8px' },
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

/** Says the song is someone else's, at a glance. */
function CoverChip({
  cover,
  compact = false,
}: {
  cover: CoverHint;
  /** The icon alone, where the word would crowd out what the chip sits beside. */
  compact?: boolean;
}) {
  const styles = useStyles();
  return (
    <span
      className={mergeClasses(styles.coverChip, compact && styles.coverChipCompact)}
      title={cover.originalArtist ? `A cover of ${cover.originalArtist}` : 'A cover of another artist’s song'}
    >
      <ArrowRepeatAll20Regular fontSize="12px" />
      {!compact && 'Cover'}
    </span>
  );
}

/** The picture that stands for a track: a video's wide thumbnail, or the square artwork of a SoundCloud track. */
function Picture({ src, url }: { src: string | null; url: string }) {
  const styles = useStyles();
  const artwork = trackWord(url) === 'track';
  const className = artwork ? mergeClasses(styles.thumb, styles.artwork) : styles.thumb;
  // A video's thumbnail is decoration beside its title; a track's artwork is the only picture of it.
  return src ? <img src={src} alt={artwork ? 'Track artwork' : ''} className={className} /> : <div className={className} />;
}

/** The tags of a track, compact enough for a popup. */
function TrackFields({
  value,
  single,
  cover,
  durationSec,
  lookup,
  onChange,
  onSingleChange,
  onCover,
  onMatch,
  onFind,
}: {
  value: TrackMeta;
  single: boolean;
  /** What the track is said to be a cover of. */
  cover: CoverMark;
  /** How long the track is, for the lookup. */
  durationSec: number | null;
  /** Asks the app what MusicBrainz holds for the track. */
  lookup: LookupSource;
  onChange: (track: TrackMeta) => void;
  onSingleChange: (single: boolean) => void;
  onCover: (cover: CoverMark) => void;
  /** A match was chosen: the track is filled from it and its album. */
  onMatch: (match: TrackMatch, details: ReleaseDetails) => void;
  /** Asks the app whom the song was originally by. */
  onFind: (title: string) => Promise<OriginalArtistCandidate[]>;
}) {
  const styles = useStyles();
  const text = (field: 'title' | 'artist' | 'album' | 'albumArtist' | 'genre') => (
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
        hint={ARTISTS_HINT}
        validationState={hasArtists(value.artist) ? 'none' : 'error'}
        validationMessage={hasArtists(value.artist) ? undefined : 'The track needs an artist.'}
      >
        <Input size="small" value={value.artist} onChange={text('artist')} />
      </Field>
      {/* What MusicBrainz holds for the track; a match fills the fields below from itself. */}
      <div className={styles.wide}>
        <LookupFields track={value} durationSec={durationSec} source={lookup} onMatch={onMatch} />
      </div>
      <Field className={styles.wide} size="small" label="Album">
        {/* A single's album follows its title, so there is nothing to type. */}
        <Input
          size="small"
          value={single ? singleAlbum(value.title) : value.album}
          onChange={text('album')}
          disabled={single}
        />
      </Field>
      <Field className={styles.wide} size="small" label="Album artist" hint={ARTISTS_HINT}>
        <Input size="small" value={value.albumArtist} onChange={text('albumArtist')} />
      </Field>
      {/* What the app worked out from the titles, to change: the file is
          marked from what is said here when it is downloaded. */}
      <div className={styles.wide}>
        <CoverFields
          title={value.title}
          artist={value.artist}
          cover={cover}
          onChange={onCover}
          find={onFind}
        />
      </div>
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
      <Field className={styles.wide} size="small" label="Genre">
        <Input size="small" value={value.genre} onChange={text('genre')} />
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
          <Body1 className={mergeClasses(styles.grow, styles.ok)}>
            {/* The player may have filed a file away before the popup saw it saved. */}
            {jobs.some((job) => job.fileLocation === 'moved')
              ? 'Saved, and already filed into your library'
              : 'Saved to your music folder'}
          </Body1>
        )}
      </div>
    </>
  );
}

/** A track the app has in the library already. */
function SavedView({ job, onEdit, onDownloadAgain }: { job: Job; onEdit: () => void; onDownloadAgain: () => void }) {
  const styles = useStyles();
  return (
    <>
      <div className={styles.body}>
        <div className={styles.track}>
          <Picture src={job.thumbnail} url={job.url} />
          <div>
            <Caption1 className={mergeClasses(styles.ok, styles.saved)}>
              <CheckmarkCircle16Filled />
              Already in your library
            </Caption1>
            <div className={styles.videoTitle}>{job.track.title}</div>
            <Caption1 className={styles.muted}>
              {[job.track.artist, job.track.album || job.track.year].filter(Boolean).join('  ·  ')}
            </Caption1>
            {job.cover && (
              <Caption1 className={styles.coverNote}>
                <CoverChip cover={job.cover} />
                {job.cover.originalArtist ? `Originally by ${job.cover.originalArtist}` : 'Original artist not named'}
              </Caption1>
            )}
          </div>
        </div>
        {job.fileLocation === 'moved' ? (
          // Filed into the player's own library since: said by its end, which is what fits here.
          <Caption1 className={mergeClasses(styles.muted, styles.path)} title={job.movedTo ?? undefined}>
            In your library at {tailOf(job.movedTo)}
          </Caption1>
        ) : (
          job.filePath && (
            <Caption1 className={mergeClasses(styles.muted, styles.path)}>Saved to {job.filePath}</Caption1>
          )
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
  /** The sites the app said it knows, once it has answered a ping; nothing before. */
  const sites = useRef<readonly string[] | undefined>(undefined);
  const generation = useRef(0);
  const cache = useMemo(() => new ProbeCache(extension.storage.session), []);
  // What is on screen as of now, for an answer that comes after an edit: a
  // release is applied over the review as it stands when its tracks arrive,
  // not as it stood at the click.
  const shown = useRef<State>(state);
  shown.current = state;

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

  /** What the popup may ask, as `openPage` needs it. */
  const source = useMemo(
    (): PageSource => ({
      kept: (link) => cache.read(pageKey(link)),
      history: async (urls) => {
        try {
          return await connection.current!.history(urls);
        } catch (error) {
          // An app that does not know the request only costs what it could
          // have said; one that cannot be reached is reported by the
          // disconnect. Anything else is said in the console, as what it costs
          // reads the same to the user: nothing is known of the tracks.
          console.warn('Ritsu could not say what became of these tracks', error);
          return [];
        }
      },
      // The answer is kept for the next opening.
      probe: async (link) => {
        const probe = await connection.current!.probe(link);
        await cache.write(pageKey(link), probe);
        return probe;
      },
    }),
    [cache],
  );

  /** Shows a page. The steps come from `openPage`; none arrives once another page is asked for. */
  const open = async (link: string, { again = false }: { again?: boolean } = {}) => {
    const mine = ++generation.current;
    // An app from before the link's site would read the link its own way: a
    // SoundCloud track as any other site's, and 30 seconds of it for the whole.
    const tooOld = tooOldFor(sites.current, link);
    if (tooOld) {
      setState({ kind: 'error', error: new RitsuError('unsupported', tooOld) });
      return;
    }
    try {
      for await (const step of openPage(link, source, { again })) {
        if (mine !== generation.current) {
          break;
        }
        // An error already shown, such as the connection breaking off, stays.
        setState((current) => (current.kind === 'error' ? current : after(step, current)));
      }
    } catch (error) {
      if (mine === generation.current) {
        fail(error);
      }
    }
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
        sites.current = pong.sites;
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

  const download = async ({ items, batchTitle }: Download) => {
    generation.current += 1;
    setState({ kind: 'loading', message: 'Adding to the queue…' });
    try {
      setState({ kind: 'working', jobs: await connection.current!.enqueue(items, batchTitle) });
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
          <FormView
            state={state}
            onTrack={(track) => setState({ ...state, track })}
            onSingle={(single) => setState({ ...state, single })}
            onCover={(cover) => setState({ ...state, cover })}
            lookup={{
              lookup: (track, durationSec) =>
                connection.current!.lookup(track.title, track.artist || undefined, durationSec ?? undefined),
              release: (match) => connection.current!.lookupRelease(match.releaseId, match.releaseGroupId),
            }}
            // The form takes the track as the match and its album give it, cover included.
            onMatch={(match, details) =>
              setState((current) => (current.kind === 'form' ? withMatch(current, match, details) : current))
            }
            onAlbumCover={(albumCover) => setState({ ...state, albumCover })}
            find={(title) => connection.current!.findOriginal(title)}
            onAgain={() => void open(state.probe.url, { again: true })}
            onBack={() => leave(state.back)}
            onDownload={(items) => void download({ items })}
            onOpenSet={(address) => void open(address)}
            onReview={async (playlist) => {
              // Going back to a review for this playlist keeps it as it was;
              // otherwise the review is built afresh, with the downloads the
              // app already has for the entries.
              if (state.back.kind === 'playlist' && state.back.probe.url === playlist.url) {
                leave(state.back);
                return;
              }
              const known = await historyOf(source, playlist);
              leave(reviewOf(playlist, known, state.probe));
            }}
          />
        )}

        {state.kind === 'playlist' && (() => {
          const matchedOnly = state.release?.matchedOnly === true;
          const offered = offeredEntries(state.probe.entries, { matchedOnly });
          const available = availableEntries(state.probe).length;
          const incomplete = incompleteTrack(state.probe.entries, { matchedOnly });
          return (
            <>
              <PlaylistReview
                state={state}
                skipUnmatched={matchedOnly}
                album={{
                  album: (title, trackCount) => connection.current!.lookupAlbum(title, trackCount),
                  release: (match) => connection.current!.lookupAlbumRelease(match.releaseId, match.releaseGroupId),
                }}
                onAlbum={(release) => {
                  const current = shown.current;
                  if (current.kind !== 'playlist') {
                    return { on: 0, of: 0 };
                  }
                  const filled = withAlbum(current, release);
                  if (filled.placed > 0) {
                    setState(filled.review);
                  }
                  return { on: filled.placed, of: filled.of };
                }}
                onSkipUnmatched={(skip) =>
                  setState((current) => (current.kind === 'playlist' ? withMatchedOnly(current, skip) : current))
                }
                onThumbnails={() =>
                  setState((current) => (current.kind === 'playlist' ? thumbnailsAgain(current) : current))
                }
                onTrack={(index, patch) =>
                  setState((current) =>
                    current.kind === 'playlist'
                      ? {
                          ...current,
                          probe: {
                            ...current.probe,
                            entries: current.probe.entries.map((entry, at): PlaylistEntry =>
                              at === index ? { ...entry, track: { ...entryTrack(entry), ...patch } } : entry,
                            ),
                          },
                        }
                      : current,
                  )
                }
                onBatch={(patch) =>
                  setState((current) =>
                    current.kind === 'playlist' ? { ...current, batch: { ...current.batch, ...patch } } : current,
                  )
                }
              />
              <div className={styles.actions}>
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<ArrowClockwise20Regular />}
                  title="Ask the app again what this holds"
                  aria-label="Look it up again"
                  onClick={() => void open(state.probe.url, { again: true })}
                />
                <Button appearance="secondary" size="small" onClick={() => leave({ kind: 'paste' })}>
                  Back
                </Button>
                {state.video && (
                  <Button
                    appearance="secondary"
                    size="small"
                    onClick={() => {
                      const form = justVideo(state);
                      if (form) {
                        leave(form);
                      }
                    }}
                  >
                    Just this video
                  </Button>
                )}
                <Button
                  appearance="primary"
                  className={styles.grow}
                  icon={<ArrowDownload20Regular />}
                  // Nothing can be asked for while a track to download lacks a title or an artist, nor when none can be.
                  disabled={offered.length === 0 || incomplete !== null}
                  onClick={() => void download(reviewDownload(state))}
                >
                  {describeDownload(offered.length, available)}
                </Button>
              </div>
            </>
          );
        })()}

        {state.kind === 'working' && <Working jobs={state.jobs} onCancel={(job) => void cancel(job)} />}

        {state.kind === 'saved' && (
          <SavedView
            job={state.job}
            onEdit={() => leave(editOf(state.job))}
            onDownloadAgain={() => void download({ items: againOf(state.job) })}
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

/** The playlist a track's link named, offered beside the track. */
function BesidePlaylist({
  playlist,
  disabled,
  onReview,
}: {
  playlist: PlaylistInfo;
  disabled: boolean;
  onReview: () => void;
}) {
  const styles = useStyles();
  const choice = playlistChoice(playlist);
  return (
    <div className={styles.playlist}>
      <div className={styles.grow}>
        <div className={styles.videoTitle}>
          {choice?.album ? 'Album' : 'Playlist'}: {playlist.title}
        </div>
        <Caption1 className={styles.muted}>{playlistSummary(playlist)}</Caption1>
      </div>
      <Button
        appearance={choice?.primary === 'playlist' ? 'primary' : 'secondary'}
        size="small"
        icon={<ArrowDownload20Regular />}
        disabled={disabled}
        onClick={onReview}
      >
        {choice?.whole}
      </Button>
    </div>
  );
}

/** The SoundCloud set a track was opened from, offered beside the track. */
function BesideSet({ address, disabled, onOpen }: { address: string; disabled: boolean; onOpen: () => void }) {
  const styles = useStyles();
  return (
    <div className={styles.playlist}>
      <div className={styles.grow}>
        <div className={styles.videoTitle}>Set: {setWord(address)}</div>
        <Caption1 className={styles.muted}>
          The set this track was opened from. Its tracks are listed to check before anything is downloaded.
        </Caption1>
      </div>
      <Button
        appearance="secondary"
        size="small"
        icon={<ArrowDownload20Regular />}
        disabled={disabled}
        onClick={onOpen}
      >
        {SET_BESIDE}
      </Button>
    </div>
  );
}

/** The tags of a track to check before downloading, with any playlist or set its link named. */
function FormView({
  state,
  onTrack,
  onSingle,
  onCover,
  lookup,
  onMatch,
  onAlbumCover,
  find,
  onAgain,
  onBack,
  onDownload,
  onReview,
  onOpenSet,
}: {
  state: Form;
  onTrack: (track: TrackMeta) => void;
  onSingle: (single: boolean) => void;
  onCover: (cover: CoverMark) => void;
  /** Asks the app what MusicBrainz holds for the track. */
  lookup: LookupSource;
  /** A match was chosen: the track is filled from it and its album, which brings its cover. */
  onMatch: (match: TrackMatch, details: ReleaseDetails) => void;
  /** Shows the album cover a lookup found in place of the track's own picture, or goes back to that. */
  onAlbumCover: (cover: { preview: string; url: string } | null) => void;
  /** Asks the app whom a song was originally by. */
  find: (title: string) => Promise<OriginalArtistCandidate[]>;
  onAgain: () => void;
  onBack: () => void;
  onDownload: (items: EnqueueItem[]) => void;
  /** Opens the review of the playlist the link named. */
  onReview: (playlist: PlaylistInfo) => void;
  /** Asks for the SoundCloud set the link named, which is listed when asked for. */
  onOpenSet: (address: string) => void;
}) {
  const styles = useStyles();
  const playlist = state.probe.playlist;
  const set = state.probe.setBeside;
  // With an album beside it, the one track is the second choice.
  const choice = playlistChoice(playlist);
  const word = trackWord(state.probe.url);
  return (
    <>
      <div className={styles.body}>
        <div className={styles.track}>
          {state.albumCover ? (
            // The album cover a match brought, square, with the way back under it.
            <div className={styles.albumCoverColumn}>
              <img
                src={state.albumCover.preview}
                alt="Album cover"
                className={mergeClasses(styles.thumb, styles.albumCover)}
              />
              <Button
                appearance="subtle"
                size="small"
                title={`Show the ${word}’s ${word === 'track' ? 'artwork' : 'thumbnail'} again, and put that into the file`}
                onClick={() => onAlbumCover(null)}
              >
                {word === 'track' ? 'Track artwork' : 'Video thumbnail'}
              </Button>
            </div>
          ) : (
            <Picture src={state.probe.thumbnail} url={state.probe.url} />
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
        {playlist && (
          // The link named a playlist besides the track: both can be had.
          <BesidePlaylist
            playlist={playlist}
            disabled={state.checking}
            onReview={() => onReview(playlist)}
          />
        )}
        {set && (
          // The link named a set besides the track: the set is not read with
          // the track, which would cost three requests of SoundCloud for each
          // of its tracks, but when it is asked for.
          <BesideSet address={set} disabled={state.checking} onOpen={() => onOpenSet(set)} />
        )}
        <TrackFields
          value={state.track}
          single={state.single}
          cover={state.cover}
          durationSec={state.probe.durationSec}
          lookup={lookup}
          onChange={onTrack}
          onSingleChange={onSingle}
          onCover={onCover}
          onMatch={onMatch}
          onFind={find}
        />
      </div>
      <div className={styles.actions}>
        <Button
          appearance="subtle"
          size="small"
          icon={<ArrowClockwise20Regular />}
          title={`Ask the app again what this ${word} is`}
          aria-label="Look it up again"
          onClick={onAgain}
        />
        <Button appearance="secondary" size="small" onClick={onBack}>
          Back
        </Button>
        <Button
          appearance={choice?.primary === 'playlist' ? 'secondary' : 'primary'}
          className={styles.grow}
          icon={state.checking ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
          disabled={state.checking || !state.track.title.trim() || !hasArtists(state.track.artist)}
          onClick={() => onDownload(formItems(state))}
        >
          {choice?.video ?? 'Download MP3'}
        </Button>
      </div>
    </>
  );
}


/** The tracks of a playlist to check before they are downloaded, with a lookup of the whole album. */
export function PlaylistReview({
  state,
  skipUnmatched,
  album,
  onAlbum,
  onSkipUnmatched,
  onThumbnails,
  onTrack,
  onBatch,
}: {
  state: Playlist;
  /** Whether tracks the release did not hold are left out of the download. */
  skipUnmatched: boolean;
  /** Asks the app what MusicBrainz holds for the album, and for the release chosen. */
  album: AlbumLookupSource;
  /** A release was chosen: the review is filled from it, and says how many of its tracks it holds. */
  onAlbum: (release: AlbumRelease) => PlacedCount;
  /** Called when the user turns skipping of unmatched tracks on or off. */
  onSkipUnmatched: (skip: boolean) => void;
  /** The release's cover comes off every track, so that each file gets its video's thumbnail again. */
  onThumbnails: () => void;
  onTrack: (index: number, patch: Partial<TrackMeta>) => void;
  onBatch: (patch: Partial<BatchTags>) => void;
}) {
  const styles = useStyles();
  const offered = offeredEntries(state.probe.entries, { matchedOnly: skipUnmatched });
  const downloads = downloadsOf(state.probe.entries, state.known);
  const saved = offered.filter((entry) => downloads.get(entry.url)?.status === 'done').length;
  const final = withBatch(state.probe.entries, state.batch, { matchedOnly: skipUnmatched });
  const incomplete = incompleteTrack(state.probe.entries, { matchedOnly: skipUnmatched });

  const number = (field: 'year') => (
    _event: ChangeEvent<HTMLInputElement>,
    data: { value: string },
  ) => onBatch({ [field]: countOf(data.value) });
  const textField = (field: 'album' | 'albumArtist' | 'genre') => (
    _event: ChangeEvent<HTMLInputElement>,
    data: { value: string },
  ) => onBatch({ [field]: data.value });
  const word = trackWord(state.probe.url);

  return (
    <div className={styles.body}>
      <div className={styles.track}>
        {state.release?.cover && (
          // The cover of the release an album lookup filled the review from, square, with the way back under it.
          <div className={styles.albumCoverColumn}>
            <img src={state.release.cover.preview} alt="Album cover" className={styles.reviewCover} />
            <Button
              appearance="subtle"
              size="small"
              title={`Put each ${word}’s own ${word === 'track' ? 'artwork' : 'thumbnail'} into its file again`}
              onClick={onThumbnails}
            >
              {word === 'track' ? 'Track artwork' : 'Video thumbnails'}
            </Button>
          </div>
        )}
        <div className={styles.reviewText}>
          <Subtitle2>{state.probe.title}</Subtitle2>
          <Caption1 className={styles.muted}>{playlistSummary(state.probe)}</Caption1>
        </div>
      </div>
      {saved > 0 && (
        <Caption1 className={styles.muted}>
          {/* "All" is all that will be downloaded: tracks left out are nobody's download. */}
          {saved === 1
            ? 'One of them is already'
            : saved === offered.length
              ? 'All of them are already'
              : `${saved} of them are already`}{' '}
          in your library.
        </Caption1>
      )}
      <div className={styles.batch}>
        <Field size="small" label="Album">
          <Input size="small" value={state.batch.album} onChange={textField('album')} />
        </Field>
        <Field size="small" label="Year">
          <Input
            size="small"
            type="number"
            min={0}
            max={9999}
            value={state.batch.year === null ? '' : String(state.batch.year)}
            onChange={number('year')}
          />
        </Field>
        <Field size="small" label="Album artist" hint={ARTISTS_HINT}>
          <Input size="small" value={state.batch.albumArtist} onChange={textField('albumArtist')} />
        </Field>
        <Field size="small" label="Genre">
          <Input size="small" value={state.batch.genre} onChange={textField('genre')} />
        </Field>
      </div>
      <Checkbox
        label="Number the tracks in order"
        checked={state.batch.numbered}
        onChange={(_, data) => onBatch({ numbered: data.checked === true })}
      />
      {/* What MusicBrainz holds for the album; the release chosen fills the list from its tracks. */}
      <AlbumLookup
        album={state.batch.album}
        entries={state.probe.entries}
        placed={state.release?.placed ?? null}
        source={album}
        onAlbum={onAlbum}
        skipUnmatched={skipUnmatched}
        onSkipUnmatched={onSkipUnmatched}
      />
      <div className={styles.entries}>
        {state.probe.entries.map((entry, index) => {
          const download = downloads.get(entry.url);
          const track = final[index]!.track;
          if (entry.unavailableReason) {
            // Said with the app's reason and nothing to type: it is left out of the download.
            return (
              <div key={`${entry.url}-${index}`} className={styles.entry}>
                <span className={mergeClasses(styles.muted, styles.entryIndex)} title={entry.unavailableReason}>
                  <Info16Regular />
                </span>
                <div className={styles.grow}>
                  {/* A track SoundCloud would not name is known by its place in the set. */}
                  <div className={mergeClasses(styles.entryTitle, styles.muted)} title={entry.title}>
                    {entry.title || `Track ${index + 1}`}
                  </div>
                  <Caption1 className={styles.muted}>{entry.unavailableReason}</Caption1>
                </div>
              </div>
            );
          }
          const skipped = isUnmatchedSkipped(entry, { matchedOnly: skipUnmatched });
          return (
            <div key={`${entry.url}-${index}`} className={styles.entry}>
              {skipped ? (
                <span className={mergeClasses(styles.muted, styles.entryIndex)} title={UNMATCHED_SKIPPED}>
                  <Info16Regular />
                </span>
              ) : (
                <span
                  className={mergeClasses(download ? undefined : styles.muted, styles.entryIndex)}
                  title={download ? describeJob(download) : undefined}
                >
                  {/* Numbered among the tracks that will be downloaded, wherever in the list this one stands. */}
                  {download ? <StatusIcon job={download} /> : (track.trackNumber ?? '')}
                </span>
              )}
              <div className={styles.grow}>
                <Input
                  size="small"
                  aria-label={`Title of track ${index + 1}`}
                  value={track.title}
                  contentAfter={entry.cover ? <CoverChip cover={entry.cover} compact /> : undefined}
                  // The app is already carrying this track, so an edit here would be lost; one that failed or was cancelled can be corrected before it is queued again.
                  disabled={skipped || (download !== undefined && isActive(download.status))}
                  onChange={(_, data) => onTrack(index, { title: data.value })}
                />
                <Input
                  size="small"
                  aria-label={`Artist of track ${index + 1}`}
                  value={track.artist}
                  // The app is already carrying this track, so an edit here would be lost; one that failed or was cancelled can be corrected before it is queued again.
                  disabled={skipped || (download !== undefined && isActive(download.status))}
                  onChange={(_, data) => onTrack(index, { artist: data.value })}
                />
                {skipped && <Caption1 className={styles.muted}>{UNMATCHED_SKIPPED}</Caption1>}
              </div>
            </div>
          );
        })}
      </div>
      {incomplete && (
        <Caption1 className={styles.failed}>
          Track {state.probe.entries.indexOf(incomplete) + 1} needs a title and an artist.
        </Caption1>
      )}
    </div>
  );
}

function PasteView({ onLookUp }: { onLookUp: (link: string) => void }) {
  const styles = useStyles();
  const [link, setLink] = useState('');
  return (
    <div className={styles.body}>
      <Body1>Open a YouTube or SoundCloud track, playlist or album in this tab, or paste a link:</Body1>
      <div className={styles.job} style={{ paddingLeft: 0 }}>
        <Input
          className={styles.grow}
          size="small"
          contentBefore={<Search20Regular />}
          placeholder="https://www.youtube.com/watch?v=…"
          aria-label="Link"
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

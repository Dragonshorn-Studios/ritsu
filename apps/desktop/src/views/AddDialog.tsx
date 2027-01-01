import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Spinner,
  makeStyles,
  mergeClasses,
  tokens,
} from '@fluentui/react-components';
import {
  ArrowDownload20Regular,
  Info16Regular,
  MusicNote220Regular,
  ReOrderDotsVertical20Regular,
} from '@fluentui/react-icons';
import {
  appliedFromRelease,
  ARTISTS_HINT,
  batchFor,
  countOf,
  coverFrom,
  describeDownload,
  entryTrack,
  formatDuration,
  hasArtists,
  incompleteTrack,
  isUnmatchedSkipped,
  offeredEntries,
  isAlbumPlaylist,
  SET_BESIDE,
  setWord,
  normalizeEntry,
  playlistChoice,
  playlistSummary,
  trackWord,
  UNMATCHED_SKIPPED,
  withBatch,
  type AlbumRelease,
  type BatchTags,
  type CoverMark,
  type PlaylistEntry,
  type PlaylistInfo,
  type ProbeResult,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, Dispatch, SetStateAction } from 'react';

import { api } from '../lib/api';
import { AlbumLookup } from '../components/AlbumLookup';
import {
  albumCoverOf,
  applyReviewAlbum,
  justThisVideoForm,
  reviewMatchedOnly,
  reviewThumbnailsAgain,
  videoItem,
  withMatch,
  type AlbumCover,
  type ReviewRelease,
  type TrackProbe,
} from '../lib/addForm';
import { renderLayout } from '../lib/layout';
import { findInLibrary, libraryNotes } from '../lib/libraryMatch';
import { useRitsu } from '../lib/ritsu';
import { CoverFields, NOT_A_COVER } from '../components/CoverFields';
import { LookupFields } from '../components/LookupFields';
import { useCommonStyles } from '../components/styles';
import { isTrackMetaValid, TrackForm } from '../components/TrackForm';
import type { LibraryTree } from '../lib/types';

const useStyles = makeStyles({
  track: { display: 'flex', gap: '12px', alignItems: 'center', minWidth: '0' },
  thumb: {
    width: '96px',
    height: '54px',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '4px',
    backgroundColor: 'var(--card)',
  },
  // The square pictures: SoundCloud's artwork, and the album cover a lookup
  // found, where a video's thumbnail is wide. With the way back to the
  // track's own picture under the latter.
  artwork: { height: '96px' },
  albumCoverColumn: { display: 'flex', flexDirection: 'column', flexShrink: 0, alignItems: 'flex-start', gap: '2px' },
  videoTitle: { fontWeight: 600, overflowWrap: 'anywhere' },
  // A playlist the track's link named, offered beside the track.
  playlist: {
    display: 'flex',
    gap: '12px',
    alignItems: 'center',
    minWidth: '0',
    padding: '8px 12px',
    borderRadius: '4px',
    backgroundColor: 'var(--layer)',
  },
  // What every track of a playlist gets.
  batch: { display: 'grid', gridTemplateColumns: '3fr 1fr', columnGap: '12px', rowGap: '8px' },
  tracks: {
    maxHeight: '340px',
    overflowY: 'auto',
    borderRadius: '4px',
    backgroundColor: 'var(--layer)',
    padding: '4px 8px',
  },
  row: {
    display: 'grid',
    gridTemplateColumns: '20px 22px 3fr 2fr',
    columnGap: '8px',
    rowGap: '2px',
    alignItems: 'center',
    padding: '6px 4px',
    borderTop: '1px solid rgba(128, 128, 128, 0.18)',
  },
  // The row a dragged track is over, and the row being dragged.
  dropHere: { boxShadow: `0 -2px 0 0 ${tokens.colorBrandForeground1}` },
  // Dragged downward, the track lands below the row it is over.
  dropBelow: { boxShadow: `0 2px 0 0 ${tokens.colorBrandForeground1}` },
  lifted: { opacity: 0.45 },
  handle: { display: 'flex', cursor: 'grab', color: 'var(--text-secondary)' },
  number: { textAlign: 'right' },
  // The file the track becomes, under its inputs, and whether the library has it.
  file: { display: 'flex', gridColumn: '3 / -1', columnGap: '8px', minWidth: '0', alignItems: 'baseline' },
  fileName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // A track the listing said cannot be had: named, with the app's reason under it, and nothing to type.
  unavailable: { gridColumn: '3 / -1', display: 'flex', flexDirection: 'column', minWidth: '0' },
  held: { flexShrink: 0, color: tokens.colorStatusWarningForeground1 },
});

/** The picture that stands for a track: a video's wide thumbnail, or the square artwork of a SoundCloud track. */
function Picture({ src, url }: { src: string | null; url: string }) {
  const styles = useStyles();
  const artwork = trackWord(url) === 'track';
  const className = artwork ? mergeClasses(styles.thumb, styles.artwork) : styles.thumb;
  // A video's thumbnail is decoration beside its title; a track's artwork is the only picture of it.
  return src ? <img src={src} alt={artwork ? 'Track artwork' : ''} className={className} /> : <div className={className} />;
}

interface AddDialogProps {
  /** The track or playlist to offer; `null` closes the dialog. */
  result: ProbeResult | null;
  /**
   * The app is being asked for something this dialog will show: the set a
   * track's link named, which is read track by track and takes a while. The
   * form waits for it, but the dialog can still be closed: what is read after
   * that shows nothing.
   */
  reading: boolean;
  onClose: () => void;
  /**
   * Asks the app for the SoundCloud set a track's link named; the dialog then
   * opens on the set's review, as on any link looked up from the paste box.
   */
  onOpenSet: (address: string) => Promise<void>;
}

/** What the review shows before its suggestions have been worked out. */
const FALLBACK_BATCH: BatchTags = {
  album: '',
  albumArtist: '',
  year: null,
  genre: '',
  numbered: true,
};

/** A note from the library, as a warning under the field it is about. */
const libraryNote = (message: string | null) =>
  message ? { validationState: 'warning' as const, validationMessage: message } : {};

/**
 * Asks for the tags of a looked-up track, or lets a playlist's tracks be
 * checked before they are downloaded. A YouTube link to a track inside an
 * album opens on the album, which is what such a link shares; the one track
 * stays a click away. A SoundCloud track opened from a set opens on the
 * track, with the set a click away: a set is listed only when asked for.
 */
export function AddDialog({ result, reading, onClose, onOpenSet }: AddDialogProps) {
  const playlist =
    result?.kind === 'playlist' ? result : result?.kind === 'track' ? (result.playlist ?? null) : null;
  const video = result?.kind === 'track' ? result : null;
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the review shows, kept here rather than in it: "Just this video"
  // and back must not throw away what was typed.
  const [tracks, setTracks] = useState<PlaylistEntry[]>([]);
  const [batch, setBatch] = useState<BatchTags>(FALLBACK_BATCH);
  const [meta, setMeta] = useState<TrackMeta | null>(null);
  // What the track is said to be a cover of: what the app worked out from
  // the titles, until it is changed.
  const [cover, setCover] = useState<CoverMark>(NOT_A_COVER);
  // The album cover a lookup found, kept the same way: the form shows it in
  // place of the track's own picture, and the download names it for the file.
  const [albumCover, setAlbumCover] = useState<AlbumCover | null>(null);
  // The release a lookup of the album filled the review with, kept apart from
  // the form's cover: the review shows its cover beside the list's name,
  // "Just this video" opens the one track as the review has it, and
  // `matchedOnly` says whether unmatched tracks are left out of the download.
  const [release, setRelease] = useState<ReviewRelease | null>(null);
  // What the library holds, for the review to say when a name is already there.
  const [library, setLibrary] = useState<LibraryTree | null>(null);
  // The tracks the app is already carrying: their rows are locked, since
  // an edit there would be lost.
  const [activeUrls, setActiveUrls] = useState<Set<string>>(new Set());
  // The lookup the state above was made for. Nothing yet on the first render,
  // so that the form is made there too, whatever the dialog opens with.
  const [startedWith, setStartedWith] = useState<ProbeResult | null | undefined>(undefined);

  useEffect(() => {
    api
      .listJobs('active', 200)
      .then((jobs) => setActiveUrls(new Set(jobs.map((job) => job.url))))
      .catch(() => undefined);
    if (result) {
      // A scan takes a moment, and one that fails only costs the review its notes.
      api
        .libraryScan()
        .then(setLibrary)
        .catch(() => undefined);
    }
  }, [result]);

  // A new link starts a new review, and one seen before keeps its edits. The
  // review is started while rendering, not in an effect afterwards: the frame
  // that opens the dialog must already hold the form. Opened empty, a dialog
  // takes the focus onto itself, and its focus trap is never armed after that:
  // every field clicked in it then gives the focus up a moment later.
  if (result !== startedWith) {
    setStartedWith(result);
    setReviewing(playlist !== null && (video === null || isAlbumPlaylist(playlist)));
    setTracks(playlist?.entries.map(normalizeEntry) ?? []);
    setBatch(playlist ? batchFor(playlist) : FALLBACK_BATCH);
    setMeta(video?.track ?? null);
    setCover(video ? coverFrom(video.cover) : NOT_A_COVER);
    setAlbumCover(null);
    setRelease(null);
  }

  /** The one track of the link, on its own: once a release filled the review, as the review has it, its cover where it took one. */
  const justThisVideo = () => {
    if (video) {
      const filled = justThisVideoForm(video, tracks, batch, release);
      if (filled) {
        setMeta(filled.meta);
        setAlbumCover(filled.albumCover);
      }
    }
    setReviewing(false);
  };

  return (
    <Dialog
      open={result !== null}
      // Kept open only while a download is on its way. A set being read does
      // not keep it: closed meanwhile, the reading has nothing to show.
      onOpenChange={(_, data) => {
        if (!data.open && !busy) {
          onClose();
        }
      }}
    >
      <DialogSurface>
        {reviewing && playlist && batch ? (
          <PlaylistReview
            playlist={playlist}
            tracks={tracks}
            batch={batch}
            setTracks={setTracks}
            setBatch={setBatch}
            busy={busy || reading}
            setBusy={setBusy}
            onClose={onClose}
            onJustThisVideo={video ? justThisVideo : null}
            activeUrls={activeUrls}
            library={library}
            release={release}
            setRelease={setRelease}
          />
        ) : video && meta ? (
          <VideoForm
            video={video}
            meta={meta}
            setMeta={setMeta}
            cover={cover}
            setCover={setCover}
            albumCover={albumCover}
            setAlbumCover={setAlbumCover}
            playlist={playlist}
            busy={busy}
            reading={reading}
            setBusy={setBusy}
            onClose={onClose}
            onReview={() => setReviewing(true)}
            onOpenSet={onOpenSet}
          />
        ) : null}
      </DialogSurface>
    </Dialog>
  );
}

interface FormProps {
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  onClose: () => void;
}

/** The tags of one track to check before downloading. */
function VideoForm({
  video,
  meta,
  setMeta,
  cover,
  setCover,
  albumCover,
  setAlbumCover,
  playlist,
  busy,
  reading,
  setBusy,
  onClose,
  onReview,
  onOpenSet,
}: FormProps & {
  video: TrackProbe;
  /** The set the link named is being read: nothing can be typed meanwhile, but the dialog can be closed. */
  reading: boolean;
  /** The tags, kept by the dialog so the round trip keeps what was typed. */
  meta: TrackMeta;
  setMeta: Dispatch<SetStateAction<TrackMeta | null>>;
  /** What the track is said to be a cover of, kept the same way. */
  cover: CoverMark;
  setCover: Dispatch<SetStateAction<CoverMark>>;
  /** The album cover a lookup found, kept the same way; null while the track's own picture is shown. */
  albumCover: AlbumCover | null;
  setAlbumCover: Dispatch<SetStateAction<AlbumCover | null>>;
  /** The playlist the link named besides the track, when it named one. */
  playlist: PlaylistInfo | null;
  onReview: () => void;
  /** Asks the app for the SoundCloud set the link named, which opens the dialog on its review. */
  onOpenSet: (address: string) => Promise<void>;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();

  const target = renderLayout(settings.layoutTemplate, meta);
  const choice = playlistChoice(playlist);
  const word = trackWord(video.url);
  const set = video.setBeside;
  // Nothing can be typed in or asked for while the form waits for a set or
  // sends a download.
  const held = busy || reading;
  const cancel = useRef<HTMLButtonElement>(null);

  // The button that asked for the set is disabled while it is read, which
  // would leave the dialog with nothing focused and Escape unheard. Cancel is
  // what is left to do there, so it takes the focus.
  useEffect(() => {
    if (reading) {
      cancel.current?.focus();
    }
  }, [reading]);

  const openSet = async () => {
    if (set) {
      await onOpenSet(set);
    }
  };

  const submit = async () => {
    setBusy(true);
    try {
      await api.enqueue([videoItem(video, meta, cover, albumCover)]);
      notify(`Added "${meta.title}" to the queue`, 'success');
      onClose();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  /** A match was chosen: the track is filled from it and its album, which brings its cover. */
  const takeMatch = (match: TrackMatch, details: ReleaseDetails) => {
    // Over what the form holds once its album has answered, which can take a
    // moment: a title typed meanwhile is kept, as a snapshot of the form
    // from the click would not know of it.
    setMeta((current) => withMatch(current ?? meta, match, details));
    setAlbumCover(albumCoverOf(details));
  };

  /** A track was chosen from a release's track list: the track is filled from it and the release, which brings its cover. */
  const takeFromRelease = (release: AlbumRelease, index: number) => {
    setMeta((current) => appliedFromRelease(current ?? meta, release, index));
    setAlbumCover(albumCoverOf(release));
  };

  return (
    <DialogBody>
      <DialogTitle>Download MP3</DialogTitle>
      <DialogContent className={common.column}>
        <div className={styles.track}>
          {albumCover ? (
            <div className={styles.albumCoverColumn}>
              <img
                src={albumCover.preview}
                alt="Album cover"
                className={mergeClasses(styles.thumb, styles.artwork)}
              />
              <Button
                appearance="subtle"
                size="small"
                title={`Show the ${word}’s ${word === 'track' ? 'artwork' : 'thumbnail'} again, and put that into the file`}
                disabled={held}
                onClick={() => setAlbumCover(null)}
              >
                {word === 'track' ? 'Track artwork' : 'Video thumbnail'}
              </Button>
            </div>
          ) : (
            <Picture src={video.thumbnail} url={video.url} />
          )}
          <div className={common.grow}>
            <div className={styles.videoTitle}>{video.title}</div>
            <div className={common.muted}>
              {[video.channel, formatDuration(video.durationSec)].filter(Boolean).join('  ·  ')}
            </div>
          </div>
        </div>
        {playlist && (
          // The link named a playlist besides the track: both can be had.
          <div className={styles.playlist}>
            <MusicNote220Regular />
            <div className={common.grow}>
              <div>
                {choice?.album ? 'From the album' : 'From the playlist'}{' '}
                <span className={styles.videoTitle}>{playlist.title}</span>
              </div>
              <div className={common.muted}>{playlistSummary(playlist)}</div>
            </div>
            <Button
              appearance={choice?.primary === 'playlist' ? 'primary' : 'secondary'}
              icon={<ArrowDownload20Regular />}
              disabled={held}
              onClick={onReview}
            >
              {choice?.whole}
            </Button>
          </div>
        )}
        {set && (
          // The link named a SoundCloud set besides the track. The set is not
          // read with the track, which would cost three requests of SoundCloud
          // for each of its tracks; it is listed when asked for.
          <div className={styles.playlist}>
            <MusicNote220Regular />
            <div className={common.grow}>
              <div>
                From the set <span className={styles.videoTitle}>{setWord(set)}</span>
              </div>
              <div className={common.muted}>
                The set this track was opened from. Its tracks are listed to check before anything is downloaded.
              </div>
            </div>
            <Button
              appearance="secondary"
              icon={reading ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
              disabled={held}
              onClick={() => void openSet()}
            >
              {SET_BESIDE}
            </Button>
          </div>
        )}
        {/* What MusicBrainz holds for the track; a match fills the tags below from itself, as does a track picked from its release. */}
        <LookupFields
          track={meta}
          durationSec={video.durationSec}
          onMatch={takeMatch}
          onReleaseTrack={takeFromRelease}
          disabled={held}
        />
        <TrackForm value={meta} onChange={setMeta} disabled={held} />
        <CoverFields
          title={meta.title}
          artist={meta.artist}
          cover={cover}
          onChange={setCover}
          disabled={held}
        />
        <div className={common.muted}>
          Saves to <span className={common.monospace}>{target || '(nothing to save yet)'}</span>
        </div>
      </DialogContent>
      <DialogActions>
        {/* Left enabled while a set is read, which is long: it is the way out of the dialog then. */}
        <DialogTrigger disableButtonEnhancement>
          <Button ref={cancel} appearance="secondary" disabled={busy}>
            Cancel
          </Button>
        </DialogTrigger>
        <Button
          // With an album beside it, the one video is the second choice.
          appearance={choice?.primary === 'playlist' ? 'secondary' : 'primary'}
          icon={busy ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
          disabled={held || !isTrackMetaValid(meta)}
          onClick={() => void submit()}
        >
          {choice?.video ?? 'Download'}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

/** A playlist's tracks and the tags they will be downloaded with, to check and change. */
export function PlaylistReview({
  playlist,
  tracks,
  batch,
  setTracks,
  setBatch,
  busy,
  setBusy,
  onClose,
  onJustThisVideo,
  activeUrls,
  library,
  release,
  setRelease,
}: FormProps & {
  playlist: PlaylistInfo;
  tracks: PlaylistEntry[];
  batch: BatchTags;
  setTracks: Dispatch<SetStateAction<PlaylistEntry[]>>;
  setBatch: Dispatch<SetStateAction<BatchTags>>;
  /** The tracks the app is already carrying; their rows are locked. */
  activeUrls: Set<string>;
  /** What the library holds, once it has been scanned. */
  library: LibraryTree | null;
  /** Offered when the link named a track besides the playlist. */
  onJustThisVideo: (() => void) | null;
  /** The release a lookup of the album filled the review with, kept by the dialog; its cover is null while the videos' thumbnails go into the files, and `matchedOnly` leaves unmatched tracks out of the download. */
  release: ReviewRelease | null;
  setRelease: Dispatch<SetStateAction<ReviewRelease | null>>;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();
  const album = isAlbumPlaylist(playlist);
  const matchedOnly = release?.matchedOnly === true;
  // What the review holds as of now, for a release whose tracks are still
  // being asked for: it is applied over the tracks, tags and release as they
  // stand when its answer comes, not as they stood at the click.
  const latest = useRef({ tracks, batch, release });
  latest.current = { tracks, batch, release };
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);

  const available = useMemo(() => offeredEntries(tracks), [tracks]);
  const final = useMemo(() => withBatch(tracks, batch, { matchedOnly }), [tracks, batch, matchedOnly]);
  // The tracks that will be downloaded; the others are listed with the reason each is left out: the app's, or that the release did not hold it, once skipping is on.
  const offered = useMemo(() => offeredEntries(final, { matchedOnly }), [final, matchedOnly]);
  // What the library holds under the names as they stand.
  const found = useMemo(
    () => findInLibrary(library, batch.albumArtist, batch.album, offered.map((entry) => entry.track.title)),
    [library, batch.albumArtist, batch.album, offered],
  );
  // What the library holds is said of the tracks that will be downloaded.
  const notes = libraryNotes(found, offered.length);
  const incomplete = incompleteTrack(tracks, { matchedOnly });
  // The file each track becomes, by the folder layout.
  const fileOf = (index: number) =>
    renderLayout(settings.layoutTemplate, final[index]!.track).split('/').pop() ?? '';
  const soundcloud = trackWord(playlist.url) === 'track';

  const text = (field: 'album' | 'albumArtist' | 'genre') =>
    (_event: ChangeEvent<HTMLInputElement>, data: { value: string }) =>
      setBatch((current) => ({ ...current, [field]: data.value }));
  const setTrack = (index: number, patch: Partial<TrackMeta>) =>
    setTracks((current) =>
      current.map((entry, at) => (at === index ? { ...entry, track: { ...entryTrack(entry), ...patch } } : entry)),
    );
  const move = (from: number, to: number) =>
    setTracks((current) => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      if (moved) {
        next.splice(to, 0, moved);
      }
      return next;
    });

  /** A release was chosen for the album: the review is filled from its tracks, and says how many of them it holds. One that holds none of them changes nothing, and the lookup says so. */
  const takeAlbum = (chosen: AlbumRelease) => {
    const next = applyReviewAlbum(latest.current.tracks, latest.current.batch, latest.current.release, chosen);
    if (next.placed === 0) {
      return { on: 0, of: offeredEntries(next.tracks).length };
    }
    setTracks(next.tracks);
    setBatch(next.batch);
    setRelease(next.release);
    return next.release!.placed;
  };
  /** The release's cover comes off every track, so that each file gets its video's thumbnail again. */
  const thumbnailsAgain = () => {
    const next = reviewThumbnailsAgain(latest.current.tracks, latest.current.release);
    setTracks(next.tracks);
    setRelease(next.release);
  };
  /** Sets whether tracks the release did not hold are left out of the download. */
  const setMatchedOnly = (skip: boolean) => setRelease((current) => reviewMatchedOnly(current, skip));

  const submit = async () => {
    setBusy(true);
    try {
      const jobs = await api.enqueuePlaylist(playlist.title, offered);
      notify(`Added ${jobs.length} tracks from "${playlist.title}"`, 'success');
      onClose();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogBody>
      <DialogTitle>{album ? 'Download album' : 'Download playlist'}</DialogTitle>
      <DialogContent className={common.column}>
        <div className={styles.track}>
          {release?.cover && (
            // The cover of the release a lookup filled the review from, square, with the way back under it.
            <div className={styles.albumCoverColumn}>
              <img
                src={release.cover.preview}
                alt="Album cover"
                className={mergeClasses(styles.thumb, styles.artwork)}
              />
              <Button
                appearance="subtle"
                size="small"
                title={`Put each ${soundcloud ? 'track’s own artwork' : 'video’s thumbnail'} into its file again`}
                disabled={busy}
                onClick={thumbnailsAgain}
              >
                {soundcloud ? 'Track artwork' : 'Video thumbnails'}
              </Button>
            </div>
          )}
          <div className={common.grow}>
            <div className={styles.videoTitle}>{playlist.title}</div>
            <div className={common.muted}>{playlistSummary(playlist)}</div>
          </div>
        </div>
        <div className={common.muted}>
          The tags are worked out from {soundcloud ? 'what SoundCloud says of each track' : "each video's title"}, or
          from MusicBrainz once the album is looked up there, and the tracks are downloaded with what you see here.
          Change what is wrong, and drag a track by its handle to put them in order.
        </div>
        {/* What MusicBrainz holds for the album; the release chosen fills the list from its tracks. */}
        <AlbumLookup
          album={batch.album}
          artist={batch.albumArtist}
          entries={tracks}
          placed={release?.placed ?? null}
          onAlbum={takeAlbum}
          skipUnmatched={matchedOnly}
          onSkipUnmatched={setMatchedOnly}
          disabled={busy}
        />
        <div className={styles.batch}>
          <Field size="small" label="Album" {...libraryNote(notes.album)}>
            <Input size="small" value={batch.album} onChange={text('album')} disabled={busy} />
          </Field>
          <Field size="small" label="Year">
            <Input
              size="small"
              type="number"
              min={0}
              max={9999}
              value={batch.year === null ? '' : String(batch.year)}
              onChange={(_, data) => setBatch((current) => ({ ...current, year: countOf(data.value) }))}
              disabled={busy}
            />
          </Field>
          <Field size="small" label="Album artist" hint={ARTISTS_HINT} {...libraryNote(notes.artist)}>
            <Input
              size="small"
              value={batch.albumArtist}
              onChange={text('albumArtist')}
              disabled={busy}
            />
          </Field>
          <Field size="small" label="Genre">
            <Input size="small" value={batch.genre} onChange={text('genre')} disabled={busy} />
          </Field>
        </div>
        <Checkbox
          label="Number the tracks in order"
          checked={batch.numbered}
          disabled={busy}
          onChange={(_, data) => setBatch((current) => ({ ...current, numbered: data.checked === true }))}
        />
        <div className={styles.tracks}>
          {tracks.map((entry, index) => {
            const track = final[index]!.track;
            if (entry.unavailableReason) {
              // Said with the app's reason and nothing to type: it is left out of the download.
              return (
                <div key={`${entry.url}#${index}`} className={styles.row}>
                  <span />
                  <span className={common.muted} title={entry.unavailableReason}>
                    <Info16Regular />
                  </span>
                  <div className={styles.unavailable}>
                    {/* A track SoundCloud would not name is known by its place in the list. */}
                    <span className={mergeClasses(common.muted, styles.fileName)} title={entry.title}>
                      {entry.title || `Track ${index + 1}`}
                    </span>
                    <span className={common.muted}>{entry.unavailableReason}</span>
                  </div>
                </div>
              );
            }
            const skipped = isUnmatchedSkipped(entry, { matchedOnly });
            return (
              <div
                key={`${entry.url}#${index}`}
                className={mergeClasses(
                  styles.row,
                  !skipped && over === index && styles.dropHere,
                  !skipped && over === index && dragging !== null && dragging < index && styles.dropBelow,
                  !skipped && dragging === index && styles.lifted,
                )}
                onDragOver={(event) => {
                  if (skipped) {
                    setOver(null);
                    return;
                  }
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setOver(index);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (!skipped && dragging !== null && dragging !== index) {
                    move(dragging, index);
                  }
                  setDragging(null);
                  setOver(null);
                }}
              >
                {skipped ? (
                  <span className={common.muted} title={UNMATCHED_SKIPPED}>
                    <Info16Regular />
                  </span>
                ) : (
                  <span
                    className={styles.handle}
                    aria-label="Drag to put the tracks in order"
                    draggable={!busy}
                    onDragStart={(event) => {
                      setDragging(index);
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', String(index));
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                      setOver(null);
                    }}
                  >
                    <ReOrderDotsVertical20Regular />
                  </span>
                )}
                <span className={mergeClasses(common.muted, styles.number)}>{skipped ? '' : (track.trackNumber ?? '')}</span>
                <Field
                  size="small"
                  validationState={skipped || track.title.trim() ? 'none' : 'error'}
                >
                  <Input
                    size="small"
                    aria-label={`Title of track ${index + 1}`}
                    value={track.title}
                    disabled={busy || activeUrls.has(entry.url) || skipped}
                    onChange={(_, data) => setTrack(index, { title: data.value })}
                  />
                </Field>
                <Field
                  size="small"
                  validationState={skipped || hasArtists(track.artist) ? 'none' : 'error'}
                  validationMessage={skipped || hasArtists(track.artist) ? undefined : 'The track needs an artist.'}
                >
                  <Input
                    size="small"
                    aria-label={`Artist of track ${index + 1}`}
                    value={track.artist}
                    disabled={busy || activeUrls.has(entry.url) || skipped}
                    onChange={(_, data) => setTrack(index, { artist: data.value })}
                  />
                </Field>
                <span className={styles.file}>
                  {skipped ? (
                    <span className={common.muted}>{UNMATCHED_SKIPPED}</span>
                  ) : (
                    <>
                      <span className={mergeClasses(common.muted, styles.fileName)} title={fileOf(index)}>
                        {fileOf(index)}
                      </span>
                      {found.held.has(track.title) && <span className={styles.held}>In your library</span>}
                    </>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </DialogContent>
      <DialogActions>
        <DialogTrigger disableButtonEnhancement>
          <Button appearance="secondary" disabled={busy}>
            Cancel
          </Button>
        </DialogTrigger>
        {onJustThisVideo && (
          <Button appearance="secondary" disabled={busy} onClick={onJustThisVideo}>
            Just this video
          </Button>
        )}
        <Button
          appearance="primary"
          icon={busy ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
          // Nothing can be asked for while a track to download lacks a title or an artist, nor when none can be.
          disabled={offered.length === 0 || incomplete !== null}
          onClick={() => void submit()}
        >
          {describeDownload(offered.length, available.length)}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

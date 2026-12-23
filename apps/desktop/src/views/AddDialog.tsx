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
  MusicNote220Regular,
  ReOrderDotsVertical20Regular,
} from '@fluentui/react-icons';
import {
  applied,
  ARTISTS_HINT,
  batchFor,
  countOf,
  coverAsked,
  coverFrom,
  entryTrack,
  formatDuration,
  hasArtists,
  incompleteTrack,
  isAlbumPlaylist,
  normalizeEntry,
  playlistChoice,
  playlistSummary,
  withBatch,
  type BatchTags,
  type CoverMark,
  type PlaylistEntry,
  type PlaylistInfo,
  type ProbeResult,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
} from '@ritsu/protocol';
import { useEffect, useMemo, useState } from 'react';
import type { ChangeEvent, Dispatch, SetStateAction } from 'react';

import { api } from '../lib/api';
import { renderLayout } from '../lib/layout';
import { findInLibrary, libraryNotes } from '../lib/libraryMatch';
import { useRitsu } from '../lib/ritsu';
import { CoverFields, NOT_A_COVER } from '../components/CoverFields';
import { LookupFields } from '../components/LookupFields';
import { useCommonStyles } from '../components/styles';
import { isTrackMetaValid, TrackForm } from '../components/TrackForm';
import type { LibraryTree } from '../lib/types';

type TrackProbe = Extract<ProbeResult, { kind: 'track' }>;

const useStyles = makeStyles({
  video: { display: 'flex', gap: '12px', alignItems: 'center', minWidth: '0' },
  thumb: {
    width: '96px',
    height: '54px',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '4px',
    backgroundColor: 'var(--card)',
  },
  // The album cover a lookup found, square where the video's thumbnail is wide,
  // with the way back to the thumbnail under it.
  albumCover: { height: '96px' },
  albumCoverColumn: { display: 'flex', flexDirection: 'column', flexShrink: 0, alignItems: 'flex-start', gap: '2px' },
  videoTitle: { fontWeight: 600, overflowWrap: 'anywhere' },
  // A playlist the video's link named, offered beside the video.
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
  held: { flexShrink: 0, color: tokens.colorStatusWarningForeground1 },
});

interface AddDialogProps {
  /** The video or playlist to offer; `null` closes the dialog. */
  result: ProbeResult | null;
  onClose: () => void;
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

/** An album cover as a lookup's answer gives it: what the form shows, and where the file gets the whole one. */
type AlbumCover = { preview: string; url: string };

/** The cover of an album as a lookup's answer gives it, or null when it has none. */
const albumCoverOf = (details: ReleaseDetails): AlbumCover | null =>
  details.cover && details.coverUrl ? { preview: details.cover, url: details.coverUrl } : null;

/**
 * Asks for the tags of a looked-up video, or lets a playlist's tracks be
 * checked before they are downloaded. A link to a video inside an album
 * opens on the album, which is what such a link shares; the one video stays
 * a click away.
 */
export function AddDialog({ result, onClose }: AddDialogProps) {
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
  // What the video is said to be a cover of: what the app worked out from
  // the titles, until it is changed.
  const [cover, setCover] = useState<CoverMark>(NOT_A_COVER);
  // The album cover a lookup found, kept the same way: the form shows it in
  // place of the video's thumbnail, and the download names it for the file.
  const [albumCover, setAlbumCover] = useState<AlbumCover | null>(null);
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
  }

  return (
    <Dialog
      open={result !== null}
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
            busy={busy}
            setBusy={setBusy}
            onClose={onClose}
            onJustThisVideo={video ? () => setReviewing(false) : null}
            activeUrls={activeUrls}
            library={library}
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
            setBusy={setBusy}
            onClose={onClose}
            onReview={() => setReviewing(true)}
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

/** The tags of one video to check before downloading. */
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
  setBusy,
  onClose,
  onReview,
}: FormProps & {
  video: TrackProbe;
  /** The tags, kept by the dialog so the round trip keeps what was typed. */
  meta: TrackMeta;
  setMeta: Dispatch<SetStateAction<TrackMeta | null>>;
  /** What the video is said to be a cover of, kept the same way. */
  cover: CoverMark;
  setCover: Dispatch<SetStateAction<CoverMark>>;
  /** The album cover a lookup found, kept the same way; null while the video's thumbnail is shown. */
  albumCover: AlbumCover | null;
  setAlbumCover: Dispatch<SetStateAction<AlbumCover | null>>;
  /** The playlist the link named besides the video, when it named one. */
  playlist: PlaylistInfo | null;
  onReview: () => void;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();

  const target = renderLayout(settings.layoutTemplate, meta);
  const choice = playlistChoice(playlist);

  const submit = async () => {
    setBusy(true);
    try {
      await api.enqueue([
        {
          url: video.url,
          track: meta,
          // What the controls say about the cover once the titles said
          // anything; left to the titles when neither does.
          cover: coverAsked(cover, video.cover),
          title: video.title,
          thumbnail: video.thumbnail,
          durationSec: video.durationSec,
          // The album cover a lookup found goes into the file in place of the thumbnail.
          ...(albumCover ? { coverUrl: albumCover.url } : {}),
        },
      ]);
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
    setMeta(applied(meta, match, details));
    setAlbumCover(albumCoverOf(details));
  };

  return (
    <DialogBody>
      <DialogTitle>Download MP3</DialogTitle>
      <DialogContent className={common.column}>
        <div className={styles.video}>
          {albumCover ? (
            <div className={styles.albumCoverColumn}>
              <img
                src={albumCover.preview}
                alt="Album cover"
                className={mergeClasses(styles.thumb, styles.albumCover)}
              />
              <Button
                appearance="subtle"
                size="small"
                title="Show the video’s thumbnail again, and put that into the file"
                disabled={busy}
                onClick={() => setAlbumCover(null)}
              >
                Video thumbnail
              </Button>
            </div>
          ) : video.thumbnail ? (
            <img src={video.thumbnail} alt="" className={styles.thumb} />
          ) : (
            <div className={styles.thumb} />
          )}
          <div className={common.grow}>
            <div className={styles.videoTitle}>{video.title}</div>
            <div className={common.muted}>
              {[video.channel, formatDuration(video.durationSec)].filter(Boolean).join('  ·  ')}
            </div>
          </div>
        </div>
        {playlist && (
          // The link named a playlist besides the video: both can be had.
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
              disabled={busy}
              onClick={onReview}
            >
              {choice?.whole}
            </Button>
          </div>
        )}
        {/* What MusicBrainz holds for the track; a match fills the tags below from itself. */}
        <LookupFields
          track={meta}
          durationSec={video.durationSec}
          onMatch={takeMatch}
          disabled={busy}
        />
        <TrackForm value={meta} onChange={setMeta} disabled={busy} />
        <CoverFields
          title={meta.title}
          artist={meta.artist}
          cover={cover}
          onChange={setCover}
          disabled={busy}
        />
        <div className={common.muted}>
          Saves to <span className={common.monospace}>{target || '(nothing to save yet)'}</span>
        </div>
      </DialogContent>
      <DialogActions>
        <DialogTrigger disableButtonEnhancement>
          <Button appearance="secondary" disabled={busy}>
            Cancel
          </Button>
        </DialogTrigger>
        <Button
          // With an album beside it, the one video is the second choice.
          appearance={choice?.primary === 'playlist' ? 'secondary' : 'primary'}
          icon={busy ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
          disabled={!isTrackMetaValid(meta)}
          onClick={() => void submit()}
        >
          {choice?.video ?? 'Download'}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

/** A playlist's tracks and the tags they will be downloaded with, to check and change. */
function PlaylistReview({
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
  /** Offered when the link named a video besides the playlist. */
  onJustThisVideo: (() => void) | null;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();
  const album = isAlbumPlaylist(playlist);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);

  const final = useMemo(() => withBatch(tracks, batch), [tracks, batch]);
  // What the library holds under the names as they stand.
  const found = useMemo(
    () => findInLibrary(library, batch.albumArtist, batch.album, final.map((entry) => entry.track.title)),
    [library, batch.albumArtist, batch.album, final],
  );
  const notes = libraryNotes(found, tracks.length);
  const incomplete = incompleteTrack(tracks);
  // The file each track becomes, by the folder layout.
  const fileOf = (index: number) =>
    renderLayout(settings.layoutTemplate, final[index]!.track).split('/').pop() ?? '';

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

  const submit = async () => {
    setBusy(true);
    try {
      const jobs = await api.enqueuePlaylist(playlist.title, final);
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
        <div className={common.grow}>
          <div className={styles.videoTitle}>{playlist.title}</div>
          <div className={common.muted}>{playlistSummary(playlist)}</div>
        </div>
        <div className={common.muted}>
          The tags are worked out from each video's title, and the tracks are downloaded with what
          you see here. Change what is wrong, and drag a track by its handle to put them in order.
        </div>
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
            return (
              <div
                key={`${entry.url}#${index}`}
                className={mergeClasses(
                  styles.row,
                  over === index && styles.dropHere,
                  over === index && dragging !== null && dragging < index && styles.dropBelow,
                  dragging === index && styles.lifted,
                )}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setOver(index);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragging !== null && dragging !== index) {
                    move(dragging, index);
                  }
                  setDragging(null);
                  setOver(null);
                }}
              >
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
                <span className={mergeClasses(common.muted, styles.number)}>
                  {batch.numbered ? index + 1 : ''}
                </span>
                <Field
                  size="small"
                  validationState={track.title.trim() ? 'none' : 'error'}
                >
                  <Input
                    size="small"
                    aria-label={`Title of track ${index + 1}`}
                    value={track.title}
                    disabled={busy || activeUrls.has(entry.url)}
                    onChange={(_, data) => setTrack(index, { title: data.value })}
                  />
                </Field>
                <Field
                  size="small"
                  validationState={hasArtists(track.artist) ? 'none' : 'error'}
                  validationMessage={hasArtists(track.artist) ? undefined : 'The track needs an artist.'}
                >
                  <Input
                    size="small"
                    aria-label={`Artist of track ${index + 1}`}
                    value={track.artist}
                    disabled={busy || activeUrls.has(entry.url)}
                    onChange={(_, data) => setTrack(index, { artist: data.value })}
                  />
                </Field>
                <span className={styles.file}>
                  <span className={mergeClasses(common.muted, styles.fileName)} title={fileOf(index)}>
                    {fileOf(index)}
                  </span>
                  {found.held.has(track.title) && <span className={styles.held}>In your library</span>}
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
          disabled={incomplete !== null}
          onClick={() => void submit()}
        >
          Download all {tracks.length}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

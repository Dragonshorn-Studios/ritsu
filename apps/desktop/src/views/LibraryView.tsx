import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Album20Regular,
  ArrowRepeatAll20Regular,
  ArrowSync20Regular,
  Edit20Regular,
  FolderOpen20Regular,
  Image20Regular,
  MusicNote220Regular,
  Play20Regular,
  ReOrderDotsVertical20Regular,
  Search20Regular,
} from '@fluentui/react-icons';
import {
  Body1,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Spinner,
  Title2,
  Tooltip,
  makeStyles,
  mergeClasses,
  shorthands,
  tokens,
} from '@fluentui/react-components';

import { CoverPicker } from '../components/CoverPicker';
import { useCommonStyles } from '../components/styles';
import { api } from '../lib/api';
import { formatDuration } from '@ritsu/protocol';
import { useRitsu } from '../lib/ritsu';
import type {
  AlbumDetail,
  AlbumEdit,
  AlbumNode,
  ArtistNode,
  CoverSource,
  CoverTarget,
  LibraryTree,
  TrackView,
} from '../lib/types';
import { EditAlbumDialog } from './EditAlbumDialog';
import { TagsDialog } from './TagsDialog';

/**
 * What is open. `artistPath` is `''` for the loose files at the root of the
 * library; `albumPath` is `null` while an artist is selected but none of its
 * albums yet.
 */
interface Selection {
  artistPath: string;
  albumPath: string | null;
}

const LOOSE_FILES = 'Loose files';
/** What the library calls the tracks of an artist that have no album. */
const NO_ALBUM = '(no album)';
/**
 * Marks a list that scrolls on its own, so that it gets the Windows 11
 * scrollbar: one that shows itself only while the list is pointed at.
 */
const PANE_SCROLL = 'pane-scroll';
/** Marks such a list while its scrollbar is to show. */
const POINTED = 'pointed';

/**
 * Whether the pointer is over an element, so that its scrollbar can show. A
 * scrollbar thumb is not repainted when the element it belongs to becomes
 * hovered, but it is when a class on that element changes: hence the state.
 */
function usePointed() {
  const [pointed, setPointed] = useState(false);
  return {
    pointed,
    handlers: {
      onPointerEnter: () => setPointed(true),
      onPointerLeave: () => setPointed(false),
    },
  };
}

const useStyles = makeStyles({
  // The three columns, each scrolling on its own inside the page's padding.
  pane: {
    display: 'flex',
    flex: '1',
    minHeight: '0',
    overflow: 'hidden',
    ...shorthands.padding('0', '24px', '24px', '24px'),
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    // Gives way before the track list does, down to a width that still shows a name.
    flex: '0 1 236px',
    minWidth: '168px',
    minHeight: '0',
    overflowX: 'hidden',
    overflowY: 'auto',
    // Nothing above the pane scrolls, so a wheel at the end of a column must
    // not travel on to the window.
    overscrollBehavior: 'contain',
    // The gutter is kept whether or not there is anything to scroll, so that
    // names do not shift sideways as a thumb appears.
    scrollbarGutter: 'stable',
    ...shorthands.padding('0', '12px', '0', '0'),
  },
  entry: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    flexShrink: 0,
    ...shorthands.border('0', 'none', 'transparent'),
    borderRadius: '4px',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'default',
    textAlign: 'left',
    ':hover': { backgroundColor: 'var(--layer)' },
  },
  entryActive: { backgroundColor: 'var(--card)' },
  artistEntry: { height: '40px', ...shorthands.padding('0', '10px') },
  albumEntry: { height: '56px', ...shorthands.padding('0', '8px') },
  albumIcon: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '40px',
    height: '40px',
    flexShrink: 0,
    borderRadius: '4px',
    backgroundColor: 'var(--layer)',
    color: tokens.colorBrandForeground1,
  },
  text: {
    flex: '1',
    minWidth: '0',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '14px',
  },
  trackPane: {
    display: 'flex',
    flexDirection: 'column',
    flex: '1',
    // A title and the row actions need this much; the columns give way first.
    minWidth: '280px',
    minHeight: '0',
    // The rows below adapt to how wide this pane is, not to the window.
    containerType: 'inline-size',
  },
  header: {
    display: 'flex',
    flexShrink: 0,
    ...shorthands.gap('16px'),
    alignItems: 'flex-start',
    ...shorthands.margin('0', '0', '12px', '0'),
    // In a short window the header gives the tracks their room back.
    '@media (max-height: 620px)': {
      ...shorthands.gap('12px'),
      ...shorthands.margin('0', '0', '8px', '0'),
    },
  },
  cover: {
    width: '120px',
    height: '120px',
    flexShrink: 0,
    objectFit: 'cover',
    borderRadius: '8px',
    backgroundColor: 'var(--layer)',
  },
  // The cover of the album being looked at, which is smaller in a short window.
  headerCover: {
    '@media (max-height: 620px)': {
      width: '72px',
      height: '72px',
      borderRadius: '6px',
    },
  },
  coverEmpty: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--text-secondary)',
  },
  headerBody: {
    display: 'flex',
    flexDirection: 'column',
    flex: '1',
    minWidth: '0',
    gap: '6px',
    '@media (max-height: 620px)': { gap: '4px' },
  },
  headerActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' },
  // The note beside "Edit album…" is the first thing to go in a short window.
  headerNote: { '@media (max-height: 620px)': { display: 'none' } },
  trackList: {
    overflowX: 'hidden',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    scrollbarGutter: 'stable',
    minHeight: '0',
    flex: '1',
  },
  number: { width: '28px', flexShrink: 0, textAlign: 'right' },
  // Says a track is someone else's song, at a glance.
  coverBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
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
    cursor: 'default',
    // Where there is no room for the word, the badge is its icon alone.
    '@container (max-width: 360px)': {
      width: '20px',
      ...shorthands.padding('0'),
      justifyContent: 'center',
    },
  },
  coverBadgeText: { '@container (max-width: 360px)': { display: 'none' } },
  // How long a track is: the first thing a row gives up when the pane is too
  // narrow to show a title and it at once. At this width the title still has
  // about 120px.
  duration: { '@container (max-width: 360px)': { display: 'none' } },
  actions: { display: 'flex', flexShrink: '0', gap: '2px' },
  // A track being dragged into a new place in its album.
  handle: { display: 'flex', flexShrink: 0, cursor: 'grab', color: 'var(--text-secondary)' },
  dropHere: { boxShadow: `0 -2px 0 0 ${tokens.colorBrandForeground1}` },
  // Dragged downward, the track lands below the row it is over.
  dropBelow: { boxShadow: `0 2px 0 0 ${tokens.colorBrandForeground1}` },
  lifted: { opacity: 0.45 },
  trackCover: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '12px',
    width: '360px',
    maxWidth: '80vw',
  },
});

/** Browses the music folder: artist, then album, then the tagged files. */
export function LibraryView() {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, setView, report, notify } = useRitsu();
  const [tree, setTree] = useState<LibraryTree | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [detail, setDetail] = useState<AlbumDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<TrackView | null>(null);
  const [editingAlbum, setEditingAlbum] = useState(false);
  const [covering, setCovering] = useState<TrackView | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  /** Which search for covers is running: the whole library's, this album's, or none. */
  const [sweeping, setSweeping] = useState<'library' | 'album' | null>(null);
  const artistPane = usePointed();
  const albumPane = usePointed();

  const scan = useCallback(async () => {
    try {
      setTree(await api.libraryScan());
    } catch (error) {
      report(error);
    }
  }, [report]);

  // Index the folder when the view opens, and again after a file is re-filed.
  useEffect(() => {
    void scan();
  }, [scan]);

  const artist: ArtistNode | null =
    selection && selection.artistPath
      ? (tree?.artists.find((candidate) => candidate.path === selection.artistPath) ?? null)
      : null;

  // Each artist starts at the top of their albums, wherever the last one was left.
  const albumColumn = useRef<HTMLDivElement>(null);
  useEffect(() => {
    albumColumn.current?.scrollTo({ top: 0 });
  }, [selection?.artistPath]);

  // `tree` is a dependency so that the album reloads after a rescan.
  useEffect(() => {
    if (selection?.albumPath === undefined || selection?.albumPath === null) {
      setDetail(null);
      return;
    }
    let disposed = false;
    setLoading(true);
    api
      .libraryAlbum(selection.albumPath)
      .then((album) => {
        if (!disposed) {
          setDetail(album);
        }
      })
      .catch((error: unknown) => report(error))
      .finally(() => {
        if (!disposed) {
          setLoading(false);
        }
      });
    return () => {
      disposed = true;
    };
  }, [selection, tree, report]);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      report(error);
    }
  };

  const applyCover = async (target: CoverTarget, source: CoverSource) => {
    setCoverBusy(true);
    try {
      const changed = await api.librarySetCover(target, source);
      const tracks = `${changed} ${changed === 1 ? 'track' : 'tracks'}`;
      notify(source.kind === 'remove' ? `Cover removed from ${tracks}` : `Cover set on ${tracks}`, 'success');
      await scan();
    } catch (error) {
      report(error);
    } finally {
      setCoverBusy(false);
    }
  };

  /** Numbers the album's tracks in a new order. */
  const reorder = async (paths: string[]) => {
    try {
      await api.libraryReorder(selection?.albumPath ?? '', paths);
      notify(`Renumbered ${paths.length} ${paths.length === 1 ? 'track' : 'tracks'}`, 'success');
    } catch (error) {
      // The files may have moved even on a failure: the view is refreshed
      // either way, below.
      report(error);
    }
    await scan();
  };

  /**
   * Marks the tracks whose title says they are covers, in one folder or in
   * the whole library, and says what came of it.
   */
  const markCovers = async (folder: string | null, scope: 'library' | 'album') => {
    setSweeping(scope);
    try {
      const sweep = await api.libraryMarkCovers(folder);
      const tracks = `${sweep.scanned} ${sweep.scanned === 1 ? 'track' : 'tracks'}`;
      const nothing = sweep.marked + sweep.updated + sweep.failed === 0;
      notify(
        nothing
          ? `No covers found among ${tracks}`
          : [
              `Looked at ${tracks}`,
              sweep.marked > 0
                ? `marked ${sweep.marked} ${sweep.marked === 1 ? 'cover' : 'covers'}`
                : '',
              sweep.updated > 0 ? `updated ${sweep.updated}` : '',
              sweep.failed > 0 ? `${sweep.failed} could not be read` : '',
            ]
              .filter(Boolean)
              .join(' · '),
        sweep.failed > 0 ? 'info' : 'success',
      );
      await scan();
    } catch (error) {
      report(error);
    } finally {
      setSweeping(null);
    }
  };

  /** Opens whichever folder the album's tracks ended up in. */
  const albumEdited = (result: AlbumEdit) => {
    notify(`${result.files} ${result.files === 1 ? 'track' : 'tracks'} updated`, 'success');
    const slash = result.albumPath.lastIndexOf('/');
    setSelection(
      slash < 0
        ? { artistPath: result.albumPath, albumPath: result.albumPath }
        : { artistPath: result.albumPath.slice(0, slash), albumPath: result.albumPath },
    );
    void scan();
  };

  if (!settings.libraryDir) {
    return (
      <div className={common.empty}>
        <MusicNote220Regular fontSize="48px" />
        <Body1>Choose a music folder and Ritsu will keep it organised by artist and album.</Body1>
        <Button appearance="primary" onClick={() => setView('settings')}>
          Choose a music folder
        </Button>
      </div>
    );
  }

  const openArtist = (item: ArtistNode) => {
    // An artist with one album may as well open straight onto it.
    const only = item.albums.length === 1 ? item.albums[0] : null;
    setSelection({ artistPath: item.path, albumPath: only?.path ?? null });
  };

  const openAlbum = (item: ArtistNode, album: AlbumNode) =>
    setSelection({ artistPath: item.path, albumPath: album.path });

  const countTracks = (source: LibraryTree) =>
    source.unsorted.length +
    source.artists.reduce(
      (sum, item) => sum + item.albums.reduce((albumSum, album) => albumSum + album.tracks.length, 0),
      0,
    );

  const albumOpen = selection?.albumPath !== null && selection?.albumPath !== undefined;
  const albumPath = selection?.albumPath ?? '';
  const isLoose = albumOpen && albumPath === '';
  const coverCount = detail?.tracks.filter((track) => track.isCover).length ?? 0;

  return (
    <div className={common.page}>
      <div className={common.pageHeader}>
        <Title2>Library</Title2>
        {tree && <Caption1 className={common.muted}>{countTracks(tree)} tracks</Caption1>}
        <div className={common.pageSpacing} />
        <Button
          appearance="secondary"
          icon={sweeping === 'library' ? <Spinner size="tiny" /> : <Search20Regular />}
          disabled={sweeping !== null}
          onClick={() => void markCovers(null, 'library')}
        >
          Find covers
        </Button>
        <Button appearance="secondary" icon={<ArrowSync20Regular />} onClick={() => void scan()}>
          Rescan
        </Button>
        <Button
          appearance="secondary"
          icon={<FolderOpen20Regular />}
          onClick={() => void run(() => api.openLibraryFolder())}
        >
          Open folder
        </Button>
      </div>

      {!tree ? (
        <div className={common.empty}>
          <Spinner label="Reading the music folder" />
        </div>
      ) : tree.artists.length === 0 && tree.unsorted.length === 0 ? (
        <div className={common.empty}>
          <Album20Regular fontSize="48px" />
          <Body1>The music folder is empty. Downloads appear here, filed by artist.</Body1>
        </div>
      ) : (
        <div className={styles.pane}>
          <div
            className={mergeClasses(styles.column, PANE_SCROLL, artistPane.pointed && POINTED)}
            {...artistPane.handlers}
          >
            {tree.unsorted.length > 0 && (
              <button
                type="button"
                className={mergeClasses(
                  styles.entry,
                  styles.artistEntry,
                  selection?.artistPath === '' && styles.entryActive,
                )}
                onClick={() => setSelection({ artistPath: '', albumPath: '' })}
              >
                <span className={styles.text}>{LOOSE_FILES}</span>
                <span className={common.muted}>{tree.unsorted.length}</span>
              </button>
            )}
            {tree.artists.map((item) => (
              <button
                key={item.path}
                type="button"
                className={mergeClasses(
                  styles.entry,
                  styles.artistEntry,
                  artist === item && styles.entryActive,
                )}
                onClick={() => openArtist(item)}
              >
                <span className={styles.text}>{item.name}</span>
                <span className={common.muted}>{item.albums.length}</span>
              </button>
            ))}
          </div>

          <div
            ref={albumColumn}
            className={mergeClasses(styles.column, PANE_SCROLL, albumPane.pointed && POINTED)}
            {...albumPane.handlers}
          >
            {artist
              ? artist.albums.map((album) => (
                  <button
                    key={album.path}
                    type="button"
                    className={mergeClasses(
                      styles.entry,
                      styles.albumEntry,
                      selection?.albumPath === album.path && styles.entryActive,
                    )}
                    onClick={() => openAlbum(artist, album)}
                  >
                    <span className={styles.albumIcon}>
                      <Album20Regular />
                    </span>
                    <span className={common.column}>
                      <span className={styles.text}>{album.name}</span>
                      <span className={common.muted}>
                        {album.tracks.length} {album.tracks.length === 1 ? 'track' : 'tracks'}
                      </span>
                    </span>
                  </button>
                ))
              : !isLoose && (
                  <Body1 className={common.muted}>Choose an artist to see their albums.</Body1>
                )}
          </div>

          <div className={styles.trackPane}>
            {!albumOpen ? (
              <Body1 className={common.muted}>Choose an artist, then an album.</Body1>
            ) : (
              <>
                <div className={styles.header}>
                  {detail?.cover ? (
                    <img
                      src={detail.cover}
                      alt="Album cover"
                      className={mergeClasses(styles.cover, styles.headerCover)}
                    />
                  ) : (
                    <div className={mergeClasses(styles.cover, styles.coverEmpty, styles.headerCover)}>
                      <Album20Regular fontSize="48px" />
                    </div>
                  )}
                  <div className={styles.headerBody}>
                    <Title2>{detail?.name ?? ''}</Title2>
                    <Body1>
                      {isLoose
                        ? 'Files directly inside the music folder'
                        : (detail?.artist ?? '')}
                    </Body1>
                    {detail && (
                      <Caption1 className={common.muted}>
                        {[
                          detail.year,
                          detail.genre,
                          detail.tracks.length
                            ? `${detail.tracks.length} ${detail.tracks.length === 1 ? 'track' : 'tracks'}`
                            : '',
                          coverCount
                            ? `${coverCount} ${coverCount === 1 ? 'cover' : 'covers'}`
                            : '',
                        ]
                          .filter(Boolean)
                          .join('  ·  ')}
                      </Caption1>
                    )}
                    {detail && detail.tracks.length > 0 && (
                      <>
                        <div className={styles.headerActions}>
                          <CoverPicker
                            hasCover={Boolean(detail.cover)}
                            busy={coverBusy}
                            onPick={(source) => void applyCover({ kind: 'album', path: albumPath }, source)}
                          />
                        </div>
                        <div className={styles.headerActions}>
                          <Button
                            size="small"
                            icon={<Edit20Regular />}
                            onClick={() => setEditingAlbum(true)}
                          >
                            Edit album…
                          </Button>
                          <Tooltip
                            content="Marks the tracks in this folder whose title says they are a cover"
                            relationship="description"
                          >
                            <Button
                              size="small"
                              icon={
                                sweeping === 'album' ? <Spinner size="tiny" /> : <Search20Regular />
                              }
                              disabled={sweeping !== null}
                              onClick={() => void markCovers(albumPath, 'album')}
                            >
                              Find covers
                            </Button>
                          </Tooltip>
                          <Caption1 className={mergeClasses(common.muted, styles.headerNote)}>
                            Cover and album details apply to every track in this folder.
                          </Caption1>
                        </div>
                      </>
                    )}
                  </div>
                </div>
                <TrackList
                  tracks={detail?.tracks ?? []}
                  loading={loading}
                  onEdit={setEditing}
                  onCover={setCovering}
                  onRun={run}
                  // The loose files at the top are no album to number.
                  onReorder={isLoose ? null : reorder}
                />
              </>
            )}
          </div>
        </div>
      )}

      <TagsDialog track={editing} onClose={() => setEditing(null)} onSaved={() => void scan()} />
      <EditAlbumDialog
        album={editingAlbum ? detail : null}
        isPlaceholder={detail?.name === NO_ALBUM}
        onClose={() => setEditingAlbum(false)}
        onSaved={albumEdited}
      />
      <TrackCoverDialog
        track={covering}
        busy={coverBusy}
        onPick={(source) =>
          covering ? applyCover({ kind: 'track', path: covering.path }, source) : undefined
        }
        onClose={() => setCovering(null)}
      />
    </div>
  );
}

/** Asks for a cover for one track, showing the one it has now. */
function TrackCoverDialog({
  track,
  busy,
  onPick,
  onClose,
}: {
  track: TrackView | null;
  busy: boolean;
  onPick: (source: CoverSource) => void;
  onClose: () => void;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { report } = useRitsu();
  // `undefined` until it has been read, so that "none" and "not yet known" differ.
  const [cover, setCover] = useState<string | null | undefined>(undefined);
  // Read when a track is chosen, and again once a change has been applied.
  useEffect(() => {
    setCover(undefined);
    if (!track || busy) {
      return;
    }
    let disposed = false;
    api
      .libraryCover(track.path)
      .then((found) => {
        if (!disposed) {
          setCover(found);
        }
      })
      .catch((error: unknown) => report(error));
    return () => {
      disposed = true;
    };
  }, [track, busy, report]);

  return (
    <Dialog
      open={track !== null}
      onOpenChange={(_, data) => {
        if (!data.open && !busy) {
          onClose();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Cover for this track</DialogTitle>
          <DialogContent className={styles.trackCover}>
            <Caption1 className={common.muted}>{track?.meta.title || track?.fileName}</Caption1>
            {cover === undefined ? (
              <Spinner size="tiny" />
            ) : cover ? (
              <img src={cover} alt="Cover of this track" className={styles.cover} />
            ) : (
              <div className={mergeClasses(styles.cover, styles.coverEmpty)}>
                <Album20Regular fontSize="48px" />
              </div>
            )}
            <CoverPicker
              hasCover={Boolean(cover)}
              busy={busy}
              onPick={(source) => {
                onPick(source);
              }}
            />
            <Caption1 className={common.muted}>
              Only this track gets the cover. To change the whole album, use the cover controls above the
              track list.
            </Caption1>
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary" disabled={busy}>
                Close
              </Button>
            </DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function TrackList({
  tracks,
  loading,
  onEdit,
  onCover,
  onRun,
  onReorder,
}: {
  tracks: TrackView[];
  loading: boolean;
  onEdit: (track: TrackView) => void;
  onCover: (track: TrackView) => void;
  onRun: (action: () => Promise<unknown>) => Promise<void>;
  /** Numbers the tracks in the order of the paths given; `null` where they cannot be put in order. */
  onReorder: ((paths: string[]) => Promise<void>) | null;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  // The track being dragged, and the one it is over, by their place in the list.
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const trackPane = usePointed();
  if (loading) {
    return <Spinner label="Reading tags" />;
  }
  if (tracks.length === 0) {
    return <Body1 className={common.muted}>No audio files here.</Body1>;
  }
  return (
    <div
      // A track on its way to a new place needs the scrollbar to aim by, and
      // the pointer has left the list by then.
      className={mergeClasses(
        styles.trackList,
        PANE_SCROLL,
        (trackPane.pointed || dragging !== null) && POINTED,
      )}
      {...trackPane.handlers}
    >
      {tracks.map((track, index) => {
        const title = track.meta.title || track.fileName;
        return (
          <div
            key={track.path}
            className={mergeClasses(
              common.item,
              over === index && styles.dropHere,
              over === index && dragging !== null && dragging < index && styles.dropBelow,
              dragging === index && styles.lifted,
            )}
            onDragOver={(event) => {
              if (!onReorder) {
                return;
              }
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setOver(index);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const from = dragging;
              setDragging(null);
              setOver(null);
              if (!onReorder || from === null || from === index) {
                return;
              }
              // The dragged track takes the place of the one it is dropped on; the rest move down.
              const paths = tracks.map((item) => item.path);
              const [moved] = paths.splice(from, 1);
              if (moved) {
                paths.splice(index, 0, moved);
              }
              void onReorder(paths);
            }}
          >
            {onReorder && (
              <span
                className={styles.handle}
                aria-label="Drag to put the album in order"
                draggable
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
            <span className={mergeClasses(styles.number, common.muted)}>
              {track.meta.trackNumber ?? ''}
            </span>
            <span className={styles.text} title={title}>
              {title}
            </span>
            {track.isCover && (
              <Tooltip
                content={
                  track.originalArtist
                    ? `A cover of ${track.originalArtist}`
                    : 'A cover of another artist’s song'
                }
                relationship="description"
              >
                <span className={styles.coverBadge}>
                  <ArrowRepeatAll20Regular fontSize="12px" />
                  <span className={styles.coverBadgeText}>Cover</span>
                </span>
              </Tooltip>
            )}
            <span className={mergeClasses(common.muted, styles.duration)}>
              {formatDuration(track.durationSec)}
            </span>
            <div className={styles.actions}>
              <Tooltip content="Play" relationship="label">
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<Play20Regular />}
                  aria-label="Play"
                  onClick={() => void onRun(() => api.openFile(track.path))}
                />
              </Tooltip>
              <Tooltip content="Show in folder" relationship="label">
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<FolderOpen20Regular />}
                  aria-label="Show in folder"
                  onClick={() => void onRun(() => api.revealFile(track.path))}
                />
              </Tooltip>
              <Tooltip content="Cover for this track" relationship="label">
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<Image20Regular />}
                  aria-label="Cover for this track"
                  onClick={() => onCover(track)}
                />
              </Tooltip>
              <Tooltip content="Edit tags" relationship="label">
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<Edit20Regular />}
                  aria-label="Edit tags"
                  onClick={() => onEdit(track)}
                />
              </Tooltip>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Looking the whole album up in MusicBrainz, the open music database, from a
 * playlist's review: what it holds for the album's name is offered, and the
 * release chosen fills the review from itself, each track's title, artists
 * and place on it, the album, who it is by, when it came out, its genre and
 * its cover. The app asks MusicBrainz; the browser asks nothing.
 */
import { useEffect, useReducer, useRef } from 'react';
import { Dismiss16Regular, Search16Regular } from '@fluentui/react-icons';
import {
  Button,
  Caption1,
  Checkbox,
  Spinner,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import {
  albumCount,
  ALBUM_TOO_OLD,
  ALBUM_UNASKED,
  albumLookupReducer,
  albumName,
  describePlaced,
  describeRelease,
  describeSkipUnmatched,
  describeSkipUnmatchedHint,
  releasePlaced,
  unmatchedCount,
  type AlbumMatch,
  type PlacedCount,
  type PlaylistEntry,
  type AlbumRelease,
} from '@ritsu/protocol';

import { RitsuError } from '../shared/native';

const useStyles = makeStyles({
  // The button, then what it brought: the releases, what the one chosen placed, or why nothing came.
  root: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', ...shorthands.gap('4px'), marginTop: '8px' },
  // What MusicBrainz holds, offered under the button to fill the review from.
  candidates: {
    alignSelf: 'stretch',
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('2px'),
    ...shorthands.padding('4px'),
    ...shorthands.borderRadius('6px'),
    backgroundColor: 'rgba(128, 128, 128, 0.12)',
  },
  candidate: { justifyContent: 'flex-start', height: 'auto', ...shorthands.padding('4px', '8px') },
  // A release's title and its line, from the left; wrapped, the lines start alike.
  candidateBody: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: '0', textAlign: 'left' },
  candidateArtists: { color: 'var(--muted)' },
  candidateLine: {
    color: 'var(--muted)',
    fontSize: '11px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '100%',
  },
  failure: { color: tokens.colorStatusDangerForeground1 },
});

/** What a review needs to look an album up, and to take a release. */
export interface AlbumLookupSource {
  /** Asks the app what MusicBrainz holds for an album; the likeliest releases first. */
  album(title: string, trackCount: number): Promise<AlbumMatch[]>;
  /** Asks the app what the release chosen says of its tracks and of itself. */
  release(match: AlbumMatch): Promise<AlbumRelease>;
}

interface AlbumLookupProps {
  /** The album as the review names it: the lookup goes by its name. */
  album: string;
  /** The list's entries: how many tracks can be had is said with the name, and the releases nearest that number are offered first. */
  entries: readonly PlaylistEntry[];
  /** What the release chosen placed, kept by the review so it survives unmounting (such as "Just this video" and back). */
  placed: PlacedCount | null;
  source: AlbumLookupSource;
  /** A release was chosen: the review is filled from it, and says how many of its tracks it holds. */
  onAlbum: (release: AlbumRelease) => PlacedCount;
  /** Whether tracks the release did not hold are left out of the download. */
  skipUnmatched: boolean;
  /** Called when the user turns skipping of unmatched tracks on or off. */
  onSkipUnmatched: (skip: boolean) => void;
}

/** Why a lookup came to nothing, in words for the review. */
function said(error: unknown): string {
  // An app from before the lookup cannot say so more kindly.
  if (error instanceof RitsuError && error.code === 'unsupported') {
    return ALBUM_TOO_OLD;
  }
  return error instanceof Error ? error.message : String(error);
}

export function AlbumLookup({
  album,
  entries,
  placed,
  source,
  onAlbum,
  skipUnmatched,
  onSkipUnmatched,
}: AlbumLookupProps) {
  const styles = useStyles();
  const [state, dispatch] = useReducer(albumLookupReducer, ALBUM_UNASKED);
  const { matches, looking, choosing, placed: localPlaced, failure } = state;
  const shownPlaced = placed ?? localPlaced;
  const unmatched = unmatchedCount(entries);
  // Which ask for this review is the current one: an answer to an earlier
  // one is for an album's name that is no longer on screen.
  const ask = useRef(0);

  // What was found was found for an album's name; another one starts over.
  useEffect(() => {
    ask.current += 1;
    dispatch({ type: 'edited' });
  }, [album]);

  // Gone from the screen, the review waits for no answer: one that comes is not applied to whatever is shown in its place.
  useEffect(() => () => {
    ask.current += 1;
  }, []);

  const lookUp = async () => {
    const mine = ++ask.current;
    dispatch({ type: 'asked' });
    try {
      const found = await source.album(albumName(album), albumCount(entries));
      dispatch({ type: 'found', current: mine === ask.current, matches: found });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'search', failure: said(error) });
    }
  };

  const choose = async (match: AlbumMatch) => {
    const mine = ++ask.current;
    dispatch({ type: 'chose', releaseId: match.releaseId });
    try {
      const release = await source.release(match);
      if (mine !== ask.current) {
        return;
      }
      // Over what the review holds once the release has answered, which can
      // take a moment: a title typed meanwhile is kept.
      const filled = onAlbum(release);
      dispatch(releasePlaced(filled.on, filled.of));
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'release', failure: said(error) });
    }
  };

  const dismiss = () => {
    // A release whose tracks are on their way is waited for no longer.
    ask.current += 1;
    dispatch({ type: 'dismissed' });
  };

  return (
    <div className={styles.root}>
      <Button
        appearance="subtle"
        size="small"
        icon={looking ? <Spinner size="tiny" /> : <Search16Regular />}
        disabled={looking || choosing !== null || !album.trim()}
        title="Ask MusicBrainz, the open music database, for this album: a release chosen fills the list from its tracks"
        onClick={() => void lookUp()}
      >
        Look up the album on MusicBrainz…
      </Button>
      {matches && matches.length > 0 && (
        <div className={styles.candidates} role="list" aria-label="Releases on MusicBrainz">
          {matches.map((match) => {
            const line = describeRelease(match);
            return (
              <div role="listitem" key={match.releaseId}>
                <Button
                  appearance="subtle"
                  size="small"
                  className={styles.candidate}
                  icon={choosing === match.releaseId ? <Spinner size="tiny" /> : undefined}
                  disabled={choosing !== null}
                  onClick={() => void choose(match)}
                >
                  <span className={styles.candidateBody}>
                    <span>
                      {match.title} <span className={styles.candidateArtists}>· {match.artists}</span>
                    </span>
                    <span className={styles.candidateLine} title={line}>
                      {line}
                    </span>
                  </span>
                </Button>
              </div>
            );
          })}
          <Button appearance="subtle" size="small" icon={<Dismiss16Regular />} onClick={dismiss}>
            Dismiss
          </Button>
        </div>
      )}
      {shownPlaced && <Caption1>{describePlaced(shownPlaced.on, shownPlaced.of, skipUnmatched)}</Caption1>}
      {shownPlaced && unmatched > 0 && (
        <Checkbox
          checked={skipUnmatched}
          disabled={choosing !== null}
          label={describeSkipUnmatched(unmatched)}
          title={describeSkipUnmatchedHint(unmatched)}
          onChange={(_, data) => onSkipUnmatched(data.checked === true)}
        />
      )}
      {failure && <Caption1 className={styles.failure}>{failure}</Caption1>}
    </div>
  );
}

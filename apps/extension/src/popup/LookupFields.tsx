/**
 * Looking the track up in MusicBrainz, the open music database: what it holds
 * for the title and the artist is offered, and the match chosen fills the tags
 * from itself and its album, cover included. The app asks MusicBrainz; the
 * browser asks nothing.
 */
import { useEffect, useReducer, useRef } from 'react';
import { Dismiss16Regular, Search16Regular } from '@fluentui/react-icons';
import {
  Button,
  Caption1,
  Spinner,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import {
  describeMatch,
  LOOKUP_TOO_OLD,
  lookupReducer,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
  UNASKED,
} from '@ritsu/protocol';

import { RitsuError } from '../shared/native';

const useStyles = makeStyles({
  // What MusicBrainz holds, offered under the button to fill the form from.
  candidates: {
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('2px'),
    marginTop: '6px',
    ...shorthands.padding('4px'),
    ...shorthands.borderRadius('6px'),
    backgroundColor: 'rgba(128, 128, 128, 0.12)',
  },
  candidate: { justifyContent: 'flex-start', height: 'auto', ...shorthands.padding('4px', '8px') },
  candidateBody: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0 },
  candidateArtists: { color: 'var(--muted)' },
  candidateLine: {
    color: 'var(--muted)',
    fontSize: '11px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '100%',
  },
  failure: { color: tokens.colorStatusDangerForeground1, marginTop: '4px' },
});

/** What a form needs to look a track up, and to take a match. */
export interface LookupSource {
  /** Asks the app what MusicBrainz holds for a track; the matches that say most first. */
  lookup(track: TrackMeta, durationSec: number | null): Promise<TrackMatch[]>;
  /** Asks the app what the album of a match says about itself. */
  release(match: TrackMatch): Promise<ReleaseDetails>;
}

interface LookupFieldsProps {
  /** The track as the form has it: the lookup goes by its title and its artist. */
  track: TrackMeta;
  /** How long the video is, to tell one recording of the song from another. */
  durationSec: number | null;
  source: LookupSource;
  /** A match was chosen: the form takes the track as the match and its album give it. */
  onMatch: (match: TrackMatch, details: ReleaseDetails) => void;
}

/** Why a lookup came to nothing, in words for the form. */
function said(error: unknown): string {
  // An app from before the lookup cannot say so more kindly.
  if (error instanceof RitsuError && error.code === 'unsupported') {
    return LOOKUP_TOO_OLD;
  }
  return error instanceof Error ? error.message : String(error);
}

export function LookupFields({ track, durationSec, source, onMatch }: LookupFieldsProps) {
  const styles = useStyles();
  const [state, dispatch] = useReducer(lookupReducer, UNASKED);
  const { matches, looking, choosing, failure } = state;
  // Which ask for this form is the current one: an answer to an earlier one
  // is for a title or an artist that is no longer on screen.
  const ask = useRef(0);

  // What was found was found for a title and an artist; another one starts over.
  useEffect(() => {
    ask.current += 1;
    dispatch({ type: 'edited' });
  }, [track.title, track.artist]);

  const lookUp = async () => {
    const mine = ++ask.current;
    dispatch({ type: 'asked' });
    try {
      const found = await source.lookup(track, durationSec);
      dispatch({ type: 'found', current: mine === ask.current, matches: found });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'lookup', failure: said(error) });
    }
  };

  const choose = async (match: TrackMatch) => {
    const mine = ++ask.current;
    dispatch({ type: 'chose', recordingId: match.recordingId });
    try {
      const details = await source.release(match);
      const current = mine === ask.current;
      if (current) {
        onMatch(match, details);
      }
      dispatch({ type: 'taken', current });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'album', failure: said(error) });
    }
  };

  return (
    <>
      <Button
        appearance="subtle"
        size="small"
        icon={looking ? <Spinner size="tiny" /> : <Search16Regular />}
        disabled={looking || choosing !== null || !track.title.trim()}
        title="Ask MusicBrainz, the open music database, for this track"
        onClick={() => void lookUp()}
      >
        Look up on MusicBrainz
      </Button>
      {matches && matches.length > 0 && (
        <div className={styles.candidates} role="list" aria-label="Matches on MusicBrainz">
          {matches.map((match) => {
            const line = [match.disambiguation ?? '', describeMatch(match)].filter(Boolean).join('  ·  ');
            return (
              <div role="listitem" key={match.recordingId}>
                <Button
                  appearance="subtle"
                  size="small"
                  className={styles.candidate}
                  icon={choosing === match.recordingId ? <Spinner size="tiny" /> : undefined}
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
          <Button
            appearance="subtle"
            size="small"
            icon={<Dismiss16Regular />}
            onClick={() => dispatch({ type: 'dismissed' })}
          >
            Dismiss
          </Button>
        </div>
      )}
      {failure && <Caption1 className={styles.failure}>{failure}</Caption1>}
    </>
  );
}

/**
 * Looking the track up in MusicBrainz, the open music database: what it holds
 * for the title and the artist is offered, and the match chosen fills the tags
 * from itself and its album, cover included. The app asks MusicBrainz; the
 * window asks the app.
 */
import { useEffect, useReducer, useRef } from 'react';
import { Dismiss20Regular, Search20Regular } from '@fluentui/react-icons';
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
  lookupReducer,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
  UNASKED,
} from '@ritsu/protocol';

import { api, messageOf } from '../lib/api';

const useStyles = makeStyles({
  // What MusicBrainz holds, offered under the button to fill the form from.
  candidates: {
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('2px'),
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
    ...shorthands.borderRadius('4px'),
    ...shorthands.padding('4px'),
    backgroundColor: 'var(--layer)',
  },
  candidate: { justifyContent: 'flex-start', height: 'auto', ...shorthands.padding('6px', '10px') },
  candidateBody: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: '0' },
  candidateLine: {
    color: 'var(--text-secondary)',
    fontSize: '12px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '100%',
  },
  failure: { color: tokens.colorStatusDangerForeground1 },
});

interface LookupFieldsProps {
  /** The track as the form has it: the lookup goes by its title and its artist. */
  track: TrackMeta;
  /** How long the video is, to tell one recording of the song from another. */
  durationSec: number | null;
  /** A match was chosen: the form takes the track as the match and its album give it. */
  onMatch: (match: TrackMatch, details: ReleaseDetails) => void;
  disabled?: boolean;
}

export function LookupFields({ track, durationSec, onMatch, disabled = false }: LookupFieldsProps) {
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
      const found = await api.lookupTrack(track.title, track.artist || undefined, durationSec ?? undefined);
      dispatch({ type: 'found', current: mine === ask.current, matches: found });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'lookup', failure: messageOf(error) });
    }
  };

  const choose = async (match: TrackMatch) => {
    const mine = ++ask.current;
    dispatch({ type: 'chose', recordingId: match.recordingId });
    try {
      const details = await api.lookupRelease(match.releaseId, match.releaseGroupId);
      const current = mine === ask.current;
      if (current) {
        onMatch(match, details);
      }
      dispatch({ type: 'taken', current });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'album', failure: messageOf(error) });
    }
  };

  return (
    <>
      <Button
        appearance="secondary"
        size="small"
        icon={looking ? <Spinner size="tiny" /> : <Search20Regular />}
        disabled={disabled || looking || choosing !== null || !track.title.trim()}
        title="Ask MusicBrainz, the open music database, for this track"
        onClick={() => void lookUp()}
      >
        Look up on MusicBrainz…
      </Button>
      {matches && matches.length > 0 && (
        <div className={styles.candidates} role="list" aria-label="Matches on MusicBrainz">
          {matches.map((match) => {
            const line = [match.disambiguation ?? '', describeMatch(match)].filter(Boolean).join('  ·  ');
            return (
              <div role="listitem" key={match.recordingId}>
                <Button
                  appearance="subtle"
                  className={styles.candidate}
                  icon={choosing === match.recordingId ? <Spinner size="tiny" /> : undefined}
                  disabled={disabled || choosing !== null}
                  onClick={() => void choose(match)}
                >
                  <span className={styles.candidateBody}>
                    <span>
                      {match.title} <span className={styles.candidateLine}>· {match.artists}</span>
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
            icon={<Dismiss20Regular />}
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

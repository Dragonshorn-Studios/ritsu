/**
 * Looking the track up in MusicBrainz, the open music database: what it holds
 * for the title and the artist is offered, and the match chosen fills the tags
 * from itself and its album, cover included. Where the search does not find
 * it, the release's page can be named by its link, or by the release's id,
 * and the track picked from the release's track list. The app asks
 * MusicBrainz; the window asks the app.
 */
import { useEffect, useReducer, useRef, useState } from 'react';
import { Dismiss20Regular, Link20Regular, Search20Regular } from '@fluentui/react-icons';
import {
  Button,
  Caption1,
  Spinner,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import {
  askMusicBrainz,
  describeMatch,
  describeRelease,
  formatDuration,
  likelyTrackOf,
  lookupReducer,
  type AlbumMatch,
  type AlbumRelease,
  type ReleaseDetails,
  type TrackMatch,
  type TrackMeta,
  UNASKED,
} from '@ritsu/protocol';

import { api, messageOf } from '../lib/api';
import { MusicBrainzLink } from './MusicBrainzLink';

const useStyles = makeStyles({
  buttons: { display: 'flex', alignItems: 'center', ...shorthands.gap('8px') },
  link: { alignSelf: 'stretch' },
  // What MusicBrainz holds, offered under the buttons to fill the form from.
  candidates: {
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('2px'),
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
    ...shorthands.borderRadius('4px'),
    ...shorthands.padding('4px'),
    backgroundColor: 'var(--layer)',
    alignSelf: 'stretch',
  },
  // A list that can be long, a group's editions or a release's tracks, scrolls; the way out under it stays.
  scroll: { maxHeight: '260px', overflowY: 'auto' },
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
  // What the list is, said once above it.
  heading: { ...shorthands.padding('4px', '10px', '0px', '10px'), color: 'var(--text-secondary)' },
  likely: { color: tokens.colorBrandForeground1, fontWeight: 600 },
  failure: { color: tokens.colorStatusDangerForeground1 },
});

interface LookupFieldsProps {
  /** The track as the form has it: the lookup goes by its title and its artist. */
  track: TrackMeta;
  /** How long the video is, to tell one recording of the song from another, and one track of a release from the rest. */
  durationSec: number | null;
  /** A match was chosen: the form takes the track as the match and its album give it. */
  onMatch: (match: TrackMatch, details: ReleaseDetails) => void;
  /** A track was picked from a release's track list: the form takes it as the release gives it. */
  onReleaseTrack: (release: AlbumRelease, index: number) => void;
  disabled?: boolean;
}

export function LookupFields({ track, durationSec, onMatch, onReleaseTrack, disabled = false }: LookupFieldsProps) {
  const styles = useStyles();
  const [state, dispatch] = useReducer(lookupReducer, UNASKED);
  const { matches, looking, choosing, failure, editions, release, opening } = state;
  // Whether the way to a release by its link is showing.
  const [picking, setPicking] = useState(false);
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

  /** A release was named by the link to its page or by its id: its tracks are offered; a release group has its editions offered first. */
  const useLink = async (text: string) => {
    const mine = ++ask.current;
    dispatch({ type: 'linkAsked' });
    try {
      const answer = await askMusicBrainz(text, { release: (id) => api.lookupAlbumRelease(id), group: api.lookupReleaseGroup });
      if (mine !== ask.current) {
        return;
      }
      if ('failure' in answer) {
        dispatch({ type: 'failed', current: true, of: 'link', failure: answer.failure });
      } else {
        const found = answer.found;
        if ('editions' in found) {
          dispatch({ type: 'editions', current: true, editions: found.editions });
        } else {
          dispatch({ type: 'opened', current: true, release: found.release });
        }
      }
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'link', failure: messageOf(error) });
    }
  };

  const chooseEdition = async (match: AlbumMatch) => {
    const mine = ++ask.current;
    dispatch({ type: 'linkAsked' });
    try {
      const opened = await api.lookupAlbumRelease(match.releaseId, match.releaseGroupId);
      if (mine !== ask.current) {
        return;
      }
      dispatch({ type: 'opened', current: true, release: opened });
    } catch (error) {
      dispatch({ type: 'failed', current: mine === ask.current, of: 'link', failure: messageOf(error) });
    }
  };

  const dismiss = () => {
    // No answer to what was asked for is applied to whatever is shown in its place.
    ask.current += 1;
    dispatch({ type: 'dismissed' });
  };

  const take = (index: number) => {
    if (release) {
      onReleaseTrack(release, index);
      dispatch({ type: 'taken', current: true });
    }
  };

  const busy = disabled || looking || choosing !== null || opening;
  // The track of the release the video probably is, offered first; the rest in the release's order.
  const likely = release ? likelyTrackOf(release, track.title, durationSec) : null;
  const offered = release
    ? release.tracks.map((_, index) => index).sort((a, b) => Number(b === likely) - Number(a === likely))
    : [];
  const editionLine = (match: AlbumMatch, line: string) => (
    <>
      <span>
        {match.title} <span className={styles.candidateLine}>· {match.artists}</span>
      </span>
      <span className={styles.candidateLine} title={line}>
        {line}
      </span>
    </>
  );

  return (
    <>
      <div className={styles.buttons}>
        <Button
          appearance="secondary"
          size="small"
          icon={looking ? <Spinner size="tiny" /> : <Search20Regular />}
          disabled={disabled || looking || choosing !== null || opening || !track.title.trim()}
          title="Ask MusicBrainz, the open music database, for this track"
          onClick={() => void lookUp()}
        >
          Look up on MusicBrainz…
        </Button>
        <Button
          appearance="secondary"
          size="small"
          icon={<Link20Regular />}
          disabled={busy}
          title="Name the release by the link to its page on MusicBrainz, or by its id, and pick the track from its track list"
          onClick={() => setPicking((shown) => !shown)}
        >
          Pick from a release…
        </Button>
      </div>
      {picking && (
        <div className={styles.link}>
          <MusicBrainzLink asking={opening} disabled={disabled || looking || choosing !== null} onUse={(text) => void useLink(text)} />
        </div>
      )}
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
            onClick={dismiss}
          >
            Dismiss
          </Button>
        </div>
      )}
      {editions && (
        // A release group was named: one of its editions is chosen for its tracks.
        <div className={styles.candidates}>
          <Caption1 className={styles.heading}>Editions of the release group. Choose one for its tracks.</Caption1>
          <div className={styles.scroll} role="list" aria-label="Editions on MusicBrainz">
            {editions.map((match) => (
              <div role="listitem" key={match.releaseId}>
                <Button appearance="subtle" className={styles.candidate} disabled={disabled || opening} onClick={() => void chooseEdition(match)}>
                  <span className={styles.candidateBody}>{editionLine(match, describeRelease(match))}</span>
                </Button>
              </div>
            ))}
          </div>
          <Button appearance="subtle" size="small" icon={<Dismiss20Regular />} onClick={dismiss}>
            Dismiss
          </Button>
        </div>
      )}
      {release && (
        // A release was named: its tracks, each to fill the form from itself.
        <div className={styles.candidates}>
          <Caption1 className={styles.heading}>
            Tracks on {release.title}
            {release.year === null ? '' : ` (${release.year})`}
            {release.albumArtists ? ` · ${release.albumArtists}` : ''}. Choose the one this video is.
          </Caption1>
          <div className={styles.scroll} role="list" aria-label="Tracks on the release">
            {offered.map((index) => {
              const on = release.tracks[index]!;
              const line = [on.artists, on.lengthSec === null ? '' : formatDuration(on.lengthSec)].filter(Boolean).join('  ·  ');
              return (
                <div role="listitem" key={index}>
                  <Button
                    appearance="subtle"
                    className={styles.candidate}
                    disabled={disabled || opening}
                    title={index === likely ? 'This is probably the track the video is, by its title and length' : undefined}
                    onClick={() => take(index)}
                  >
                    <span className={styles.candidateBody}>
                      <span className={index === likely ? styles.likely : undefined}>
                        {index + 1}. {on.title}
                        {index === likely && <span className={styles.candidateLine}> · probably this one</span>}
                      </span>
                      <span className={styles.candidateLine} title={line}>
                        {line}
                      </span>
                    </span>
                  </Button>
                </div>
              );
            })}
          </div>
          <Button appearance="subtle" size="small" icon={<Dismiss20Regular />} onClick={dismiss}>
            Dismiss
          </Button>
        </div>
      )}
      {failure && <Caption1 className={styles.failure}>{failure}</Caption1>}
    </>
  );
}

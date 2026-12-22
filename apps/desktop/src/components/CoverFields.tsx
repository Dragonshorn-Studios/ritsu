import { useEffect, useState } from 'react';
import { Dismiss20Regular, Search20Regular } from '@fluentui/react-icons';
import {
  Button,
  Caption1,
  Checkbox,
  Field,
  Input,
  Spinner,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import {
  coverCredited,
  coverTicked,
  isAmongArtists,
  type CoverMark,
  type OriginalArtistCandidate,
} from '@ritsu/protocol';

import { api, messageOf } from '../lib/api';

/** A track said to be no cover. */
export const NOT_A_COVER: CoverMark = { isCover: false, originalArtist: '' };

const useStyles = makeStyles({
  input: { display: 'flex', flex: '1', minWidth: '0', ...shorthands.gap('6px') },
  // What YouTube found, offered under the field to fill it from.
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
  candidateTitle: {
    color: 'var(--text-secondary)',
    fontSize: '12px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '100%',
  },
  failure: { color: tokens.colorStatusDangerForeground1 },
});

interface CoverFieldsProps {
  /** The song's title, which the lookup goes by. */
  title: string;
  /** Who made this recording; the original artist is someone else. */
  artist: string;
  cover: CoverMark;
  onChange: (cover: CoverMark) => void;
  disabled?: boolean;
}

/**
 * Whether the track is a cover, and whose song it was. The name can be
 * looked up: YouTube is asked for the song, and whoever its videos name
 * most often is offered to fill the field with.
 */
export function CoverFields({ title, artist, cover, onChange, disabled = false }: CoverFieldsProps) {
  const styles = useStyles();
  const [candidates, setCandidates] = useState<OriginalArtistCandidate[] | null>(null);
  const [finding, setFinding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // What was found was found for a title; another title starts over.
  useEffect(() => {
    setCandidates(null);
    setFailure(null);
  }, [title]);

  const find = async () => {
    setFinding(true);
    setFailure(null);
    try {
      // Whoever made this recording is not the original artist, whoever of several it is.
      const found = (await api.findOriginalArtists(title)).filter(
        (candidate) => !isAmongArtists(candidate.artist, artist),
      );
      setCandidates(found);
      if (found.length === 0) {
        setFailure('Nothing found for this title.');
      }
    } catch (error) {
      setCandidates(null);
      setFailure(messageOf(error));
    } finally {
      setFinding(false);
    }
  };

  return (
    <>
      <Checkbox
        label="Cover"
        checked={cover.isCover}
        disabled={disabled}
        onChange={(_, data) => onChange(coverTicked(cover, data.checked === true))}
      />
      <Field label="Original artist" hint="Whose song it was originally, when it is known.">
        <div className={styles.input}>
          <Input
            value={cover.originalArtist}
            disabled={disabled || !cover.isCover}
            maxLength={500}
            placeholder="Not named"
            onChange={(_, data) => onChange(coverCredited(cover, data.value))}
          />
          <Button
            appearance="secondary"
            size="small"
            icon={finding ? <Spinner size="tiny" /> : <Search20Regular />}
            disabled={disabled || finding || !cover.isCover || !title.trim()}
            title="Look on YouTube for who first did this song"
            onClick={() => void find()}
          >
            Find…
          </Button>
        </div>
      </Field>
      {candidates && candidates.length > 0 && (
        <div className={styles.candidates} role="list" aria-label="Original artists found on YouTube">
          {candidates.map((candidate, at) => (
            <div role="listitem" key={`${candidate.artist}#${at}`}>
              <Button
                appearance="subtle"
                className={styles.candidate}
                disabled={disabled}
                onClick={() => {
                  onChange(coverCredited(cover, candidate.artist));
                  setCandidates(null);
                }}
              >
                <span className={styles.candidateBody}>
                  <span>{candidate.artist}</span>
                  <span className={styles.candidateTitle} title={candidate.title}>
                    {candidate.title}
                  </span>
                </span>
              </Button>
            </div>
          ))}
          <Button
            appearance="subtle"
            size="small"
            icon={<Dismiss20Regular />}
            onClick={() => setCandidates(null)}
          >
            Dismiss
          </Button>
        </div>
      )}
      {failure && <Caption1 className={styles.failure}>{failure}</Caption1>}
    </>
  );
}

/**
 * Whether the video is a cover, and whose song it is: a checkbox beside the
 * original artist's name, which can be looked up. YouTube is asked for the
 * song, and whoever its videos name most often is offered to fill the field.
 */
import { useEffect, useState } from 'react';
import { Dismiss16Regular, Search16Regular } from '@fluentui/react-icons';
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

import { RitsuError } from '../shared/native';

const useStyles = makeStyles({
  // The checkbox sits level with the input beside it, not with its label.
  row: { display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: '10px', alignItems: 'end' },
  tick: { ...shorthands.padding('0', '0', '4px') },
  // What YouTube found, offered under the field to fill it from.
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
  candidateTitle: {
    color: 'var(--muted)',
    fontSize: '11px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '100%',
  },
  failure: { color: tokens.colorStatusDangerForeground1, marginTop: '4px' },
});

interface CoverFieldsProps {
  /** The song's title, which the lookup goes by. */
  title: string;
  /** Who made this recording; the original artist is someone else. */
  artist: string;
  cover: CoverMark;
  onChange: (cover: CoverMark) => void;
  /** Asks the app whom the song was originally by. */
  find: (title: string) => Promise<OriginalArtistCandidate[]>;
}

export function CoverFields({ title, artist, cover, onChange, find }: CoverFieldsProps) {
  const styles = useStyles();
  const [candidates, setCandidates] = useState<OriginalArtistCandidate[] | null>(null);
  const [finding, setFinding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // What was found was found for a title; another title starts over.
  useEffect(() => {
    setCandidates(null);
    setFailure(null);
  }, [title]);

  const lookUp = async () => {
    setFinding(true);
    setFailure(null);
    try {
      // Whoever made this recording is not the original artist, whoever of several it is.
      const found = (await find(title)).filter((candidate) => !isAmongArtists(candidate.artist, artist));
      setCandidates(found);
      if (found.length === 0) {
        setFailure('Nothing found for this title.');
      }
    } catch (error) {
      setCandidates(null);
      let reason = error instanceof Error ? error.message : String(error);
      // An app from before the lookup cannot say so more kindly.
      if (error instanceof RitsuError && error.code === 'unsupported') {
        reason = 'This Ritsu is too old to look for the original artist. Update it.';
      }
      setFailure(reason);
    } finally {
      setFinding(false);
    }
  };

  return (
    <>
      <div className={styles.row}>
        <Checkbox
          className={styles.tick}
          size="medium"
          label="Cover"
          title="The song is someone else’s; the file is marked as a cover"
          checked={cover.isCover}
          onChange={(_, data) => onChange(coverTicked(cover, data.checked === true))}
        />
        <Field size="small" label="Original artist">
          <Input
            size="small"
            value={cover.originalArtist}
            disabled={!cover.isCover}
            maxLength={500}
            placeholder={cover.isCover ? 'Not named' : 'Not a cover'}
            onChange={(_, data) => onChange(coverCredited(cover, data.value))}
            contentAfter={
              <Button
                appearance="subtle"
                size="small"
                icon={finding ? <Spinner size="tiny" /> : <Search16Regular />}
                disabled={finding || !cover.isCover || !title.trim()}
                title="Look on YouTube for who first did this song"
                aria-label="Look for the original artist"
                onClick={() => void lookUp()}
              >
                Find
              </Button>
            }
          />
        </Field>
      </div>
      {candidates && candidates.length > 0 && (
        <div className={styles.candidates} role="list" aria-label="Original artists found on YouTube">
          {candidates.map((candidate, at) => (
            <div role="listitem" key={`${candidate.artist}#${at}`}>
              <Button
                appearance="subtle"
                size="small"
                className={styles.candidate}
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
            icon={<Dismiss16Regular />}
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

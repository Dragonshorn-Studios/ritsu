/**
 * The link to a release's page on MusicBrainz, or the release's id, given by
 * hand where a search does not find the release, as a title many albums share
 * is not told apart by its words. Said here, it is asked for on **Use it** or
 * on Enter; the app asks MusicBrainz, and whoever gave the link is told what
 * it named.
 */
import { useState } from 'react';
import { Link20Regular } from '@fluentui/react-icons';
import { Button, Input, Spinner, makeStyles, shorthands } from '@fluentui/react-components';

const useStyles = makeStyles({
  // The link, and beside it the way to have it asked for.
  row: { display: 'flex', alignItems: 'center', ...shorthands.gap('6px'), width: '100%' },
  field: { flexGrow: 1, minWidth: 0 },
});

interface MusicBrainzLinkProps {
  /** The link is being asked for: nothing more can be given until it has answered. */
  asking: boolean;
  disabled?: boolean;
  /** The link or the id as it was given, trimmed. */
  onUse: (text: string) => void;
}

export function MusicBrainzLink({ asking, disabled = false, onUse }: MusicBrainzLinkProps) {
  const styles = useStyles();
  const [link, setLink] = useState('');
  const use = () => {
    const said = link.trim();
    if (said && !asking && !disabled) {
      onUse(said);
    }
  };
  return (
    <div className={styles.row}>
      <Input
        size="small"
        className={styles.field}
        placeholder="Or paste the release's MusicBrainz link, or its id"
        aria-label="Link to the release on MusicBrainz, or its id"
        title="The address of the release's page on musicbrainz.org, or the id in it"
        value={link}
        disabled={disabled || asking}
        onChange={(_, data) => setLink(data.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            use();
          }
        }}
      />
      <Button
        appearance="secondary"
        size="small"
        icon={asking ? <Spinner size="tiny" /> : <Link20Regular />}
        disabled={disabled || asking || !link.trim()}
        onClick={use}
      >
        Use it
      </Button>
    </div>
  );
}

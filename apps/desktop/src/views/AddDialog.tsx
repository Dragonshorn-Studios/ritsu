import {
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Spinner,
  Button,
  makeStyles,
} from '@fluentui/react-components';
import { ArrowDownload20Regular } from '@fluentui/react-icons';
import { formatDuration, type ProbeResult, type TrackMeta } from '@ritsu/protocol';
import { useEffect, useState } from 'react';

import { api } from '../lib/api';
import { renderLayout } from '../lib/layout';
import { useRitsu } from '../lib/ritsu';
import { useCommonStyles } from '../components/styles';
import { isTrackMetaValid, TrackForm } from '../components/TrackForm';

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
  videoTitle: { fontWeight: 600, overflowWrap: 'anywhere' },
  entries: {
    maxHeight: '280px',
    overflowY: 'auto',
    borderRadius: '4px',
    backgroundColor: 'var(--layer)',
    padding: '8px 12px',
  },
  entry: { display: 'flex', gap: '12px', padding: '4px 0', minHeight: '24px' },
});

interface AddDialogProps {
  /** The video or playlist to offer; `null` closes the dialog. */
  result: ProbeResult | null;
  onClose: () => void;
}

/** Asks for the tags of a looked-up video, or confirms a whole playlist. */
export function AddDialog({ result, onClose }: AddDialogProps) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();
  const [meta, setMeta] = useState<TrackMeta | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setMeta(result?.kind === 'track' ? result.track : null);
  }, [result]);

  const target = meta ? renderLayout(settings.layoutTemplate, meta) : '';

  const submit = async () => {
    if (!result) {
      return;
    }
    setBusy(true);
    try {
      if (result.kind === 'track' && meta) {
        await api.enqueue([
          {
            url: result.url,
            track: meta,
            title: result.title,
            thumbnail: result.thumbnail,
            durationSec: result.durationSec,
          },
        ]);
        notify(`Added "${meta.title}" to the queue`, 'success');
      } else if (result.kind === 'playlist') {
        const jobs = await api.enqueuePlaylist(result.title, result.entries);
        notify(`Added ${jobs.length} tracks from "${result.title}"`, 'success');
      }
      onClose();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  const invalid = result?.kind === 'track' && (!meta || !isTrackMetaValid(meta));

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
        <DialogBody>
          <DialogTitle>
            {result?.kind === 'playlist' ? 'Download playlist' : 'Download MP3'}
          </DialogTitle>
          <DialogContent className={common.column}>
            {result?.kind === 'track' && meta && (
              <>
                <div className={styles.track}>
                  {result.thumbnail ? (
                    <img src={result.thumbnail} alt="" className={styles.thumb} />
                  ) : (
                    <div className={styles.thumb} />
                  )}
                  <div className={common.grow}>
                    <div className={styles.videoTitle}>{result.title}</div>
                    <div className={common.muted}>
                      {[result.channel, formatDuration(result.durationSec)]
                        .filter(Boolean)
                        .join('  ·  ')}
                    </div>
                  </div>
                </div>
                <TrackForm value={meta} onChange={setMeta} disabled={busy} />
                <div className={common.muted}>
                  Saves to{' '}
                  <span className={common.monospace}>{target || '(nothing to save yet)'}</span>
                </div>
              </>
            )}
            {result?.kind === 'playlist' && (
              <>
                <div className={common.muted}>
                  {result.count} videos
                  {result.truncated ? ` (showing the first ${result.entries.length})` : ''}.
                  Each one is tagged from its own metadata. You can edit the tags afterwards in
                  the Library.
                </div>
                <div className={styles.entries}>
                  {result.entries.map((entry, index) => (
                    <div key={`${entry.url}-${index}`} className={styles.entry}>
                      <span className={common.muted}>{index + 1}</span>
                      <span className={common.grow}>{entry.title}</span>
                      <span className={common.muted}>{formatDuration(entry.durationSec)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary" disabled={busy}>
                Cancel
              </Button>
            </DialogTrigger>
            <Button
              appearance="primary"
              icon={busy ? <Spinner size="tiny" /> : <ArrowDownload20Regular />}
              disabled={invalid}
              onClick={() => void submit()}
            >
              {result?.kind === 'playlist'
                ? `Download all ${result.entries.length}`
                : 'Download'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

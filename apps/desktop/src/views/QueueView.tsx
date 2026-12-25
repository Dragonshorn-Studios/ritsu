import { useRef, useState } from 'react';
import type { ClipboardEvent } from 'react';
import { describeJob, isActive, trackLabel, type Job, type ProbeResult } from '@ritsu/protocol';
import {
  ArrowClockwise20Regular,
  ArrowDownload20Regular,
  ArrowSync16Filled,
  CheckmarkCircle16Filled,
  Delete20Regular,
  DismissCircle16Filled,
  FolderOpen20Regular,
  MusicNote220Regular,
  Play20Regular,
  Search20Regular,
} from '@fluentui/react-icons';
import {
  Body1,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Input,
  ProgressBar,
  Spinner,
  Title2,
  Tooltip,
  makeStyles,
  shorthands,
} from '@fluentui/react-components';

import { api } from '../lib/api';
import { useRitsu } from '../lib/ritsu';
import { useCommonStyles } from '../components/styles';
import { AddDialog } from './AddDialog';

const useStyles = makeStyles({
  lookup: { maxWidth: '720px', flex: '1' },
  status: { display: 'flex', flexShrink: 0, width: '20px', justifyContent: 'center' },
  waiting: { color: 'var(--text-secondary)' },
  ok: { color: '#6bbe45' },
  failed: { color: '#e81123' },
  body: { flex: '1', minWidth: '0' },
  title: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '14px',
  },
  progress: { ...shorthands.margin('4px', '0', '0', '0') },
  actions: { display: 'flex', flexShrink: 0, gap: '2px' },
});

/** A small mark saying what became of a job. */
function StatusIcon({ status }: { status: Job['status'] }) {
  const styles = useStyles();
  switch (status) {
    case 'done':
      return <CheckmarkCircle16Filled className={styles.ok} />;
    case 'failed':
      return <DismissCircle16Filled className={styles.failed} />;
    case 'queued':
      return <ArrowSync16Filled className={styles.waiting} />;
    case 'probing':
    case 'downloading':
    case 'tagging':
      return <Spinner size="tiny" />;
    default:
      return <DismissCircle16Filled className={styles.waiting} />;
  }
}

function JobRow({ job, onRemove }: { job: Job; onRemove: (job: Job) => void }) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { report } = useRitsu();
  const active = isActive(job.status);
  // A file that was looked for and not found cannot be played or shown; one
  // that was not looked for is taken to be where it was filed.
  const found = job.fileLocation !== 'missing';
  const canOpen = job.status === 'done' && found && Boolean(job.filePath || job.movedTo);
  const where = job.movedTo ?? job.filePath ?? '';

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      report(error);
    }
  };

  return (
    <div className={common.item}>
      <span className={styles.status}>
        <StatusIcon status={job.status} />
      </span>
      <div className={styles.body}>
        <div className={styles.title} title={trackLabel(job.track.artist, job.track.title)}>
          {trackLabel(job.track.artist, job.track.title)}
        </div>
        <div className={common.muted} title={where}>
          {describeJob(job)}
        </div>
        {(job.status === 'downloading' || job.status === 'probing') && (
          <ProgressBar
            className={styles.progress}
            // Probing has no fraction to show, so the bar just moves.
            value={job.status === 'downloading' ? job.progress : undefined}
          />
        )}
      </div>
      <div className={styles.actions}>
        {canOpen && (
          <>
            <Tooltip content="Play" relationship="label">
              <Button
                appearance="subtle"
                size="small"
                icon={<Play20Regular />}
                aria-label="Play"
                onClick={() => void run(() => api.openJobFile(job.id))}
              />
            </Tooltip>
            <Tooltip content="Show in folder" relationship="label">
              <Button
                appearance="subtle"
                size="small"
                icon={<FolderOpen20Regular />}
                aria-label="Show in folder"
                onClick={() => void run(() => api.showJobFile(job.id))}
              />
            </Tooltip>
          </>
        )}
        {(job.status === 'failed' || job.status === 'cancelled') && (
          <Tooltip content="Try again" relationship="label">
            <Button
              appearance="subtle"
              size="small"
              icon={<ArrowClockwise20Regular />}
              aria-label="Try again"
              onClick={() => void run(() => api.retryJob(job.id))}
            />
          </Tooltip>
        )}
        {active ? (
          <Button
            appearance="secondary"
            size="small"
            onClick={() => void run(() => api.cancelJob(job.id))}
          >
            Cancel
          </Button>
        ) : (
          <Tooltip content="Remove from list" relationship="label">
            <Button
              appearance="subtle"
              size="small"
              icon={<Delete20Regular />}
              aria-label="Remove from list"
              onClick={() => onRemove(job)}
            />
          </Tooltip>
        )}
      </div>
    </div>
  );
}

function RemoveDialog({ job, onClose }: { job: Job | null; onClose: () => void }) {
  const common = useCommonStyles();
  const { report } = useRitsu();
  const [deleteFile, setDeleteFile] = useState(false);
  // Only a file in the music folder is Ritsu's to delete: one a player has
  // taken away is the player's now, and one that is gone needs no deleting.
  const mayDelete = job?.status === 'done' && job.fileLocation !== 'moved' && job.fileLocation !== 'missing';

  const confirm = async () => {
    if (!job) {
      return;
    }
    try {
      await api.removeJob(job.id, deleteFile && mayDelete);
      setDeleteFile(false);
      onClose();
    } catch (error) {
      report(error);
    }
  };

  return (
    <Dialog
      open={job !== null}
      onOpenChange={(_, data) => {
        if (!data.open) {
          onClose();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Remove this download from the list?</DialogTitle>
          <DialogContent className={common.column}>
            <Body1>{job ? trackLabel(job.track.artist, job.track.title) : ''}</Body1>
            {mayDelete && (
              <Checkbox
                checked={deleteFile}
                onChange={(_, data) => setDeleteFile(data.checked === true)}
                label="Also delete the file from the music folder"
              />
            )}
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary">Keep it</Button>
            </DialogTrigger>
            <Button appearance="primary" onClick={() => void confirm()}>
              Remove
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/** The download queue and the history of finished downloads. */
export function QueueView() {
  const styles = useStyles();
  const common = useCommonStyles();
  const { jobs, setView, report } = useRitsu();
  const [url, setUrl] = useState('');
  const [looking, setLooking] = useState(false);
  const [adding, setAdding] = useState<ProbeResult | null>(null);
  const [removing, setRemoving] = useState<Job | null>(null);

  const active = jobs.filter((job) => isActive(job.status));
  const history = jobs.filter((job) => !isActive(job.status));

  // Each lookup is of its own moment. A later lookup, or the dialog's being
  // closed while one is on its way (as the one that opens a set may be, which
  // reads the set track by track), leaves its answer nothing to show: shown,
  // it would open the dialog again over the queue, or over what was asked
  // for last.
  const asked = useRef(0);
  const lookUp = async (link: string) => {
    const mine = ++asked.current;
    setLooking(true);
    try {
      const found = await api.probe(link);
      if (mine === asked.current) {
        setAdding(found);
        setUrl('');
      }
    } catch (error) {
      if (mine === asked.current) {
        report(error);
      }
    } finally {
      if (mine === asked.current) {
        setLooking(false);
      }
    }
  };
  const closeDialog = () => {
    asked.current += 1;
    setAdding(null);
    setLooking(false);
  };

  // Pasting a link is all it takes: there is no Enter to press.
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData('text').trim();
    if (/^https?:\/\/\S+$/i.test(text)) {
      event.preventDefault();
      setUrl(text);
      void lookUp(text);
    }
  };

  return (
    <div className={common.page}>
      <div className={common.pageHeader}>
        <Title2>Queue</Title2>
      </div>
      <div className={common.scroll}>
        <div className={common.row}>
          <Input
            className={styles.lookup}
            size="large"
            contentBefore={looking ? <Spinner size="tiny" /> : <Search20Regular />}
            placeholder="Paste a YouTube or SoundCloud link…"
            aria-label="Link"
            value={url}
            onChange={(_, data) => setUrl(data.value)}
            onPaste={onPaste}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && url.trim()) {
                void lookUp(url.trim());
              }
            }}
          />
          <Button
            appearance="primary"
            size="large"
            icon={<ArrowDownload20Regular />}
            disabled={!url.trim() || looking}
            onClick={() => void lookUp(url.trim())}
          >
            Look up
          </Button>
        </div>

        {active.length > 0 && (
          <>
            <h3 className={common.sectionTitle}>Downloading ({active.length})</h3>
            <div>
              {active.map((job) => (
                <JobRow key={job.id} job={job} onRemove={setRemoving} />
              ))}
            </div>
          </>
        )}

        {active.length === 0 && history.length === 0 ? (
          <div className={common.empty}>
            <MusicNote220Regular fontSize="48px" />
            <Body1>
              Paste a YouTube or SoundCloud link above. Ritsu downloads it as MP3 and files it under the artist.
            </Body1>
            <Button appearance="secondary" onClick={() => setView('library')}>
              Browse the library
            </Button>
          </div>
        ) : (
          <>
            <h3 className={common.sectionTitle}>
              {history.length > 0 ? `Recent (${history.length})` : 'Recent'}
            </h3>
            {history.map((job) => (
              <JobRow key={job.id} job={job} onRemove={setRemoving} />
            ))}
          </>
        )}
      </div>

      <AddDialog result={adding} reading={looking} onClose={closeDialog} onOpenSet={lookUp} />
      <RemoveDialog job={removing} onClose={() => setRemoving(null)} />
    </div>
  );
}

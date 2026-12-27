import { useRef, useState } from 'react';
import type { ClipboardEvent } from 'react';
import {
  batchActions,
  batchName,
  batchProgress,
  countBatch,
  countInQueue,
  countTracks,
  describeAlbum,
  describeBatch,
  describeJob,
  groupJobs,
  isActive,
  isDownloading,
  isRitsusToDelete,
  removalOf,
  showsTracks,
  trackLabel,
  type Batch,
  type Job,
  type ProbeResult,
  type QueueEntry,
} from '@ritsu/protocol';
import {
  Album20Regular,
  ArrowClockwise20Regular,
  ArrowDownload20Regular,
  ArrowSync16Filled,
  CheckmarkCircle16Filled,
  ChevronDown20Regular,
  ChevronRight20Regular,
  Clock16Regular,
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
  mergeClasses,
  shorthands,
  tokens,
} from '@fluentui/react-components';

import { api } from '../lib/api';
import { chooseTracks, tracksChoice } from '../lib/batchChoice';
import { eachJob } from '../lib/jobs';
import { useRitsu } from '../lib/ritsu';
import type { Removed } from '../lib/types';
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
  // A batch's name, set apart from the tracks listed under it.
  batchTitle: { fontWeight: 600 },
  // A tile where a track's row has its mark: the mark of a batch, an album's
  // or a playlist's.
  album: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '32px',
    height: '32px',
    ...shorthands.borderRadius('4px'),
    backgroundColor: 'var(--layer)',
    color: tokens.colorBrandForeground1,
  },
  // Where a batch's toggle stands, wider than a track's mark.
  toggle: { flexShrink: 0 },
  // A batch's tracks, in under its name: their text starts where its does.
  tracks: { ...shorthands.padding('0', '0', '0', '48px') },
});

/** A small mark saying what became of a job. */
function StatusIcon({ status, waiting = false }: { status: Job['status']; waiting?: boolean }) {
  const styles = useStyles();
  switch (status) {
    case 'done':
      return <CheckmarkCircle16Filled className={styles.ok} />;
    case 'failed':
      return <DismissCircle16Filled className={styles.failed} />;
    case 'queued':
      return waiting ? (
        <Clock16Regular className={styles.waiting} />
      ) : (
        <ArrowSync16Filled className={styles.waiting} />
      );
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
  const { report, setYoutubeWizardOpen } = useRitsu();
  const active = isActive(job.status);
  // A file that was looked for and not found cannot be played or shown; one
  // that was not looked for is taken to be where it was filed.
  const found = job.fileLocation !== 'missing';
  const canOpen = job.status === 'done' && found && Boolean(job.filePath || job.movedTo);
  const where = job.movedTo ?? job.filePath ?? '';
  const needsYoutubeSetup =
    job.status === 'failed' &&
    /youtube\.com|youtu\.be/i.test(job.url) &&
    Boolean(job.error && /not a bot|403/i.test(job.error));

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
        <StatusIcon status={job.status} waiting={Boolean(job.waitSec && job.waitSec > 0)} />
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
        {needsYoutubeSetup && (
          <Button
            appearance="secondary"
            size="small"
            onClick={() => setYoutubeWizardOpen(true)}
          >
            YouTube setup
          </Button>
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

/**
 * The name line of a batch: what became of its tracks and how much of it is
 * downloaded, and buttons that do what a track's do, to every track at once.
 */
function BatchHeader({
  batch,
  open,
  onToggle,
  onRemove,
}: {
  batch: Batch;
  open: boolean;
  onToggle: () => void;
  onRemove: (batch: Batch) => void;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { report } = useRitsu();
  const count = countBatch(batch.jobs);
  const { again, cancel } = batchActions(batch.jobs);
  const name = batchName(batch);
  const tracks = `${count.total} ${count.total === 1 ? 'track' : 'tracks'}`;

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      report(error);
    }
  };

  return (
    <div className={common.item}>
      <Button
        appearance="subtle"
        size="small"
        className={styles.toggle}
        icon={open ? <ChevronDown20Regular /> : <ChevronRight20Regular />}
        aria-expanded={open}
        aria-label={(open ? 'Hide ' : 'Show ') + tracks + ' of ' + name}
        onClick={onToggle}
      />
      <span className={styles.album} aria-hidden="true">
        <Album20Regular />
      </span>
      <div className={styles.body}>
        <div className={mergeClasses(styles.title, styles.batchTitle)} title={name}>
          {name}
        </div>
        <div className={common.muted}>
          {[describeAlbum(batch.jobs), describeBatch(count)].filter(Boolean).join(' · ')}
        </div>
        {/* How much is downloaded, for as long as not every track is. */}
        {count.done < count.total && (
          <ProgressBar className={styles.progress} value={batchProgress(batch.jobs)} aria-label={`${name}: ${describeBatch(count)}`} />
        )}
      </div>
      <div className={styles.actions}>
        {again.length > 0 && (
          <Button
            appearance="secondary"
            size="small"
            icon={<ArrowClockwise20Regular />}
            onClick={() => void run(() => api.retryJobs(again.map((job) => job.id)))}
          >
            Try again ({again.length})
          </Button>
        )}
        {cancel.length > 0 ? (
          <Button
            appearance="secondary"
            size="small"
            // Said by name, as the rows under have "Cancel" of their own.
            aria-label={`Cancel the download of ${name}`}
            onClick={() => void run(() => eachJob(cancel, (job) => api.cancelJob(job.id)))}
          >
            Cancel
          </Button>
        ) : (
          <Tooltip content={`Remove ${name} from the list`} relationship="label">
            <Button
              appearance="subtle"
              size="small"
              icon={<Delete20Regular />}
              aria-label={`Remove ${name} from the list`}
              onClick={() => onRemove(batch)}
            />
          </Tooltip>
        )}
      </div>
    </div>
  );
}

/**
 * Asks before taking a download, or the tracks of one batch, off the list,
 * offering to delete what is Ritsu's to delete. Open while `removal` is set.
 */
export function RemoveDialog({ removal, onClose }: { removal: QueueEntry | null; onClose: () => void }) {
  const common = useCommonStyles();
  const { report } = useRitsu();
  const [deleteFile, setDeleteFile] = useState(false);
  const jobs: readonly Job[] = removal?.kind === 'batch' ? removal.jobs : removal ? [removal.job] : [];
  // Only what `isRitsusToDelete` says is offered, and what is offered is deleted.
  const files = jobs.filter(isRitsusToDelete);
  const several = jobs.length > 1;

  const close = () => {
    // What was chosen for one removal is not carried over to the next.
    setDeleteFile(false);
    onClose();
  };

  const confirm = async () => {
    if (!removal) {
      return;
    }
    const { ids, deleteFiles } = removalOf(jobs, deleteFile);
    try {
      const removed: Removed =
        removal.kind === 'batch'
          ? await api.removeJobs(ids, deleteFiles)
          : await api.removeJob(removal.job.id, deleteFiles.includes(removal.job.id));
      close();
      if (removed.undeleted.length > 0) {
        // The downloads are off the list all the same; the files are still there.
        report(
          new Error(
            removed.undeleted.length === 1
              ? 'The file could not be deleted. It may be open in another program.'
              : `${removed.undeleted.length} files could not be deleted. They may be open in another program.`,
          ),
        );
      }
    } catch (error) {
      report(error);
    }
  };

  return (
    <Dialog
      open={removal !== null}
      onOpenChange={(_, data) => {
        if (!data.open) {
          close();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>
            {several ? `Remove these ${jobs.length} downloads from the list?` : 'Remove this download from the list?'}
          </DialogTitle>
          <DialogContent className={common.column}>
            <Body1>
              {removal?.kind === 'batch'
                ? batchName(removal)
                : removal
                  ? trackLabel(removal.job.track.artist, removal.job.track.title)
                  : ''}
            </Body1>
            {files.length > 0 && (
              <Checkbox
                checked={deleteFile}
                onChange={(_, data) => setDeleteFile(data.checked === true)}
                label={
                  files.length === 1
                    ? 'Also delete the file from the music folder'
                    : `Also delete the ${files.length} files from the music folder`
                }
              />
            )}
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary">{several ? 'Keep them' : 'Keep it'}</Button>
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
  const [removing, setRemoving] = useState<QueueEntry | null>(null);
  // Drawn again when a choice is made, as the choices outlive this view.
  const [, redraw] = useState(0);

  // A batch stands where its first track does, whole: under Downloading
  // while any of its tracks is in the queue, its finished ones with it.
  const entries = groupJobs(jobs);
  const downloading = entries.filter(isDownloading);
  const recent = entries.filter((entry) => !isDownloading(entry));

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

  /** One entry of the list as drawn: a track's row, or a batch's name line with its tracks' rows under it. */
  const listed = (entry: QueueEntry) => {
    if (entry.kind === 'track') {
      return <JobRow key={entry.job.id} job={entry.job} onRemove={(job) => setRemoving({ kind: 'track', job })} />;
    }
    const open = showsTracks(tracksChoice(entry.id), countBatch(entry.jobs));
    return (
      <div key={`batch ${entry.id}`}>
        <BatchHeader
          batch={entry}
          open={open}
          onToggle={() => {
            chooseTracks(entry.id, !open);
            redraw((seen) => seen + 1);
          }}
          onRemove={setRemoving}
        />
        {open && (
          <div className={styles.tracks}>
            {entry.jobs.map((job) => (
              <JobRow key={job.id} job={job} onRemove={(job) => setRemoving({ kind: 'track', job })} />
            ))}
          </div>
        )}
      </div>
    );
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

        {downloading.length > 0 && (
          <>
            {/* As it always did, "Downloading" counts the tracks in the queue, an album's finished ones listed with it notwithstanding. */}
            <h3 className={common.sectionTitle}>Downloading ({countInQueue(downloading)})</h3>
            <div>{downloading.map(listed)}</div>
          </>
        )}

        {downloading.length === 0 && recent.length === 0 ? (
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
              {recent.length > 0 ? `Recent (${countTracks(recent)})` : 'Recent'}
            </h3>
            {recent.map(listed)}
          </>
        )}
      </div>

      <AddDialog result={adding} reading={looking} onClose={closeDialog} onOpenSet={lookUp} />
      <RemoveDialog removal={removing} onClose={() => setRemoving(null)} />
    </div>
  );
}

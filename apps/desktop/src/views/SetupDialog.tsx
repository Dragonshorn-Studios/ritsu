import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import {
  CheckmarkCircle16Filled,
  CloudArrowDown20Regular,
  Folder20Regular,
} from '@fluentui/react-icons';
import {
  Body1,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  ProgressBar,
  Spinner,
  makeStyles,
  mergeClasses,
  tokens,
} from '@fluentui/react-components';

import { useCommonStyles } from '../components/styles';
import { api } from '../lib/api';
import { useRitsu } from '../lib/ritsu';
import type { EngineKind, EngineProgress } from '../lib/types';

const SIZE_LABEL: Record<EngineKind, string> = { ytdlp: '23 MB', ffmpeg: 'about 80 MB' };

const useStyles = makeStyles({
  step: { display: 'grid', gridTemplateColumns: '24px 1fr auto', columnGap: '12px', alignItems: 'center' },
  done: { color: '#6bbe45' },
  pending: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    borderRadius: '10px',
    backgroundColor: 'var(--layer)',
    fontSize: '12px',
  },
  problem: { color: tokens.colorPaletteRedForeground1, gridColumn: '2 / -1' },
  progress: { gridColumn: '2 / -1' },
});

function Step({
  index,
  done,
  title,
  description,
  children,
}: {
  index: number;
  done: boolean;
  title: string;
  description: string;
  children: ReactNode;
}) {
  const styles = useStyles();
  const common = useCommonStyles();
  return (
    <div className={common.column}>
      <div className={styles.step}>
        {done ? (
          <CheckmarkCircle16Filled className={styles.done} />
        ) : (
          <span className={styles.pending} aria-label={`Step ${index}`}>
            {index}
          </span>
        )}
        {/* A block, so that the title and its description sit on their own lines. */}
        <div className={common.column}>
          <Body1>
            <strong>{title}</strong>
          </Body1>
          <Body1 className={common.muted}>{description}</Body1>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * Shown until the app is usable: a music folder is chosen and the engine is
 * installed. Both can also be done later in Settings.
 */
export function SetupDialog() {
  const common = useCommonStyles();
  const styles = useStyles();
  const { snapshot, settings, updateSettings, engineProgress, report, setView } = useRitsu();
  const engine = snapshot!.engine;
  // What still has to be installed in this run; the engine only runs one
  // install at a time, so they are started one after the other.
  const [queue, setQueue] = useState<EngineKind[]>([]);
  const requested = useRef(new Set<EngineKind>());

  useEffect(() => {
    const next = queue[0];
    if (!next || engine.busy || requested.current.has(next)) {
      return;
    }
    requested.current.add(next);
    api.engineInstall(next).catch((error: unknown) => {
      requested.current.delete(next);
      setQueue([]);
      report(error);
    });
  }, [queue, engine.busy, report]);

  useEffect(() => {
    const current = queue[0];
    if (!engineProgress || !current || engineProgress.kind !== current) {
      return;
    }
    if (engineProgress.phase === 'done') {
      requested.current.delete(current);
      setQueue((rest) => rest.slice(1));
    } else if (engineProgress.phase === 'failed') {
      requested.current.delete(current);
      setQueue([]);
    }
  }, [engineProgress, queue]);

  const missing: EngineKind[] = [
    ...(!engine.ytdlp ? (['ytdlp'] as const) : []),
    ...(!engine.ffmpeg ? (['ffmpeg'] as const) : []),
  ];
  const progress = running(engineProgress);
  const sizes = missing.map((kind) => SIZE_LABEL[kind]).join(' and ');

  const chooseFolder = async () => {
    try {
      const picked = await open({ directory: true, multiple: false, title: 'Choose a music folder' });
      if (typeof picked === 'string') {
        await updateSettings({ libraryDir: picked });
      }
    } catch (error) {
      report(error);
    }
  };

  return (
    <Dialog open>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Set up Ritsu</DialogTitle>
          <DialogContent className={common.column}>
            <Body1 className={common.muted}>
              Two things are needed before the first download. You can also do them later in
              Settings.
            </Body1>

            <Step
              index={1}
              done={Boolean(settings.libraryDir)}
              title="Choose a music folder"
              description="Downloads are filed inside it, by artist and album."
            >
              <Button icon={<Folder20Regular />} onClick={() => void chooseFolder()}>
                {settings.libraryDir ? 'Choose another…' : 'Choose folder…'}
              </Button>
            </Step>

            <Step
              index={2}
              done={engine.ready}
              title="Download the engine"
              description={`yt-dlp and ffmpeg, fetched once from their official releases (${sizes || 'already installed'}).`}
            >
              {engine.ready ? null : (
                <Button
                  appearance="primary"
                  icon={queue.length > 0 ? <Spinner size="tiny" /> : <CloudArrowDown20Regular />}
                  disabled={Boolean(engine.busy) || queue.length > 0}
                  onClick={() => setQueue(missing)}
                >
                  Download
                </Button>
              )}
            </Step>

            {progress && (
              <div className={mergeClasses(common.column, styles.progress)}>
                <Body1>
                  {progress.phase === 'download' ? 'Downloading' : progress.phase === 'verify' ? 'Verifying' : 'Unpacking'}{' '}
                  {progress.kind === 'ytdlp' ? 'yt-dlp' : 'ffmpeg'}
                  {progress.total
                    ? `  ·  ${Math.round(progress.received / 1048576)} of ${Math.round(progress.total / 1048576)} MB`
                    : ''}
                </Body1>
                <ProgressBar
                  value={
                    progress.phase === 'download' && progress.total
                      ? Math.min(1, progress.received / progress.total)
                      : undefined
                  }
                />
              </div>
            )}
            {engine.lastError && !progress && <Body1 className={styles.problem}>{engine.lastError}</Body1>}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={() => setView('settings')}>
              Open Settings
            </Button>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="primary">Later</Button>
            </DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function running(progress: EngineProgress | null): EngineProgress | null {
  return progress && progress.phase !== 'done' && progress.phase !== 'failed' ? progress : null;
}

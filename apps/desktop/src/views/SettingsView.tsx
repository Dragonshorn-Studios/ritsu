import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import type { TrackMeta } from '@ritsu/protocol';
import {
  ArrowSync20Regular,
  CheckmarkCircle16Filled,
  CloudArrowDown20Regular,
  ErrorCircle16Filled,
  Folder20Regular,
  FolderOpen20Regular,
} from '@fluentui/react-icons';
import {
  Badge,
  Body1,
  Button,
  Caption1,
  Field,
  Input,
  ProgressBar,
  Radio,
  RadioGroup,
  Select,
  Spinner,
  Switch,
  Textarea,
  Title2,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';

import { useCommonStyles } from '../components/styles';
import { api } from '../lib/api';
import { LAYOUT_TOKENS, renderLayout, validateLayout } from '../lib/layout';
import { useRitsu } from '../lib/ritsu';
import type {
  AudioQuality,
  ComponentInfo,
  EngineKind,
  EngineProgress,
  PlayerStatus,
  Settings,
  ThemeMode,
} from '../lib/types';

const QUALITIES: ReadonlyArray<{ value: AudioQuality; label: string }> = [
  { value: 'vbr0', label: 'High (variable, about 245 kbps)' },
  { value: 'k320', label: '320 kbps' },
  { value: 'k192', label: '192 kbps' },
  { value: 'k128', label: '128 kbps' },
];

/** Shown under the folder layout to say what it produces. */
const SAMPLE: TrackMeta = {
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  albumArtist: '',
  trackNumber: 1,
  year: 2000,
  genre: '',
};

const CHROME_ID = /^[a-p]{32}$/;

type RunningProgress = EngineProgress & {
  phase: Exclude<EngineProgress['phase'], 'done' | 'failed'>;
};

const PHRASES: Record<RunningProgress['phase'], string> = {
  download: 'Downloading',
  verify: 'Verifying the download:',
  extract: 'Unpacking',
};

const useStyles = makeStyles({
  sections: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    maxWidth: '860px',
    paddingBottom: '24px',
  },
  sectionTitle: { fontSize: '14px', fontWeight: 600, margin: '0 0 12px' },
  setting: {
    display: 'grid',
    gridTemplateColumns: '240px 1fr',
    ...shorthands.gap('0px', '16px'),
    alignItems: 'start',
    minHeight: '32px',
  },
  settingLabel: { display: 'flex', flexDirection: 'column', gap: '2px' },
  control: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0' },
  tool: {
    display: 'grid',
    gridTemplateColumns: '88px 1fr auto',
    columnGap: '12px',
    alignItems: 'center',
    ...shorthands.padding('8px', '0'),
    ...shorthands.borderBottom('1px', 'solid', 'var(--stroke)'),
  },
  toolName: { fontWeight: 600 },
  path: { overflowWrap: 'anywhere' },
  ok: { color: '#6bbe45' },
  problem: { color: tokens.colorPaletteRedForeground1 },
});

/** One named setting: its label on the left, its control on the right. */
function Setting({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const styles = useStyles();
  const common = useCommonStyles();
  return (
    <div className={styles.setting}>
      <div className={styles.settingLabel}>
        <Body1>{label}</Body1>
        {hint && <Caption1 className={common.muted}>{hint}</Caption1>}
      </div>
      <div className={styles.control}>{children}</div>
    </div>
  );
}

/** Whether the player's library is there to be asked where it moved files to. */
function PlayerLine() {
  const common = useCommonStyles();
  // `failed`: the app could not say, which is not the same as the player being absent.
  const [status, setStatus] = useState<PlayerStatus | 'failed' | null>(null);
  useEffect(() => {
    let disposed = false;
    api
      .playerStatus()
      .catch((): 'failed' => 'failed')
      .then((found) => {
        if (!disposed) {
          setStatus(found);
        }
      });
    return () => {
      disposed = true;
    };
  }, []);

  const text = (() => {
    if (!status) {
      return 'Looking…';
    }
    if (status === 'failed') {
      return 'Could not look just now.';
    }
    if (!status.found) {
      return 'Not found on this computer. A file moved out of the music folder by hand cannot be followed.';
    }
    if (status.tracks === null) {
      return 'Found, but its library could not be read just now.';
    }
    return `Following the downloads it moves into its library (${status.tracks.toLocaleString()} tracks).`;
  })();
  return (
    <Setting
      label="MediaMonkey"
      hint="When it moves a download out of the music folder, Ritsu asks its library where the file went, so the download stays in yours."
    >
      <Body1 className={common.muted}>{text}</Body1>
    </Setting>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const common = useCommonStyles();
  const styles = useStyles();
  return (
    <section className={common.card}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      <div className={common.column}>{children}</div>
    </section>
  );
}

/** Applies a settings change, showing an error if it is refused. */
function useChange() {
  const { updateSettings, report } = useRitsu();
  return (patch: Partial<Settings>) => updateSettings(patch).catch(report);
}

function LibrarySection() {
  const common = useCommonStyles();
  const { settings, updateSettings, report } = useRitsu();
  const change = useChange();
  const [layout, setLayout] = useState(settings.layoutTemplate);

  // A rollback moves the text back to what is really saved.
  useEffect(() => setLayout(settings.layoutTemplate), [settings.layoutTemplate]);

  const layoutError = validateLayout(layout);
  const commitLayout = () => {
    const trimmed = layout.trim();
    if (!layoutError && trimmed !== settings.layoutTemplate) {
      void change({ layoutTemplate: trimmed });
    }
  };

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
    <Section title="Music folder">
      <Setting label="Folder" hint="Finished downloads are filed inside it.">
        <div className={common.row}>
          <Input
            className={common.grow}
            readOnly
            aria-label="Music folder"
            value={settings.libraryDir ?? 'Not chosen yet'}
          />
          <Button icon={<Folder20Regular />} onClick={() => void chooseFolder()}>
            Choose…
          </Button>
          <Button
            icon={<FolderOpen20Regular />}
            disabled={!settings.libraryDir}
            onClick={() => api.openLibraryFolder().catch(report)}
          >
            Open
          </Button>
        </div>
      </Setting>
      <Setting
        label="Folder layout"
        hint={`Placeholders: ${LAYOUT_TOKENS.map((token) => `{${token}}`).join(' ')}`}
      >
        <Field
          validationState={layoutError ? 'error' : 'none'}
          validationMessage={
            layoutError ?? `For example: ${renderLayout(layout, SAMPLE) || '—'}`
          }
        >
          <Input
            aria-label="Folder layout"
            value={layout}
            onChange={(_, data) => setLayout(data.value)}
            onBlur={commitLayout}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitLayout();
              }
            }}
          />
        </Field>
      </Setting>
      <Setting label="Audio quality" hint="Applies to new downloads.">
        <Select
          aria-label="Audio quality"
          value={settings.audioQuality}
          onChange={(_, data) => void change({ audioQuality: data.value as AudioQuality })}
        >
          {QUALITIES.map((quality) => (
            <option key={quality.value} value={quality.value}>
              {quality.label}
            </option>
          ))}
        </Select>
      </Setting>
      <Setting
        label="Cover files"
        hint="Also keep each album's cover as cover.jpg in its folder, for Windows folder pictures and players that look for one there. MediaMonkey shows embedded covers without it."
      >
        <Switch
          aria-label="Also keep a cover.jpg in each album folder"
          checked={settings.saveAlbumArtFile}
          onChange={(_, data) => void change({ saveAlbumArtFile: data.checked })}
        />
      </Setting>
      <PlayerLine />
      <Setting
        label="Notifications"
        hint="A Windows notification when a download finishes or fails."
      >
        <Switch
          aria-label="Notifications"
          checked={settings.notifications}
          onChange={(_, data) => void change({ notifications: data.checked })}
        />
      </Setting>
    </Section>
  );
}

function AppearanceSection() {
  const { settings, colorMode } = useRitsu();
  const change = useChange();
  return (
    <Section title="Appearance">
      <Setting label="Theme" hint={`Windows is in ${colorMode} mode right now.`}>
        <RadioGroup
          layout="horizontal"
          aria-label="Theme"
          value={settings.themeMode}
          onChange={(_, data) => void change({ themeMode: data.value as ThemeMode })}
        >
          <Radio value="system" label="Match Windows" />
          <Radio value="light" label="Light" />
          <Radio value="dark" label="Dark" />
        </RadioGroup>
      </Setting>
      <Setting label="Accent color" hint="Use the accent color chosen in Windows settings.">
        <Switch
          aria-label="Use the Windows accent color"
          checked={settings.useSystemAccent}
          onChange={(_, data) => void change({ useSystemAccent: data.checked })}
        />
      </Setting>
    </Section>
  );
}

/** The install or update that is running now, if any. */
function runningProgress(progress: EngineProgress | null): RunningProgress | null {
  if (!progress || progress.phase === 'done' || progress.phase === 'failed') {
    return null;
  }
  return progress as RunningProgress;
}

function ToolRow({
  name,
  kind,
  info,
  busy,
  onInstall,
}: {
  name: string;
  kind: EngineKind;
  info: ComponentInfo | null;
  busy: boolean;
  onInstall: (kind: EngineKind) => void;
}) {
  const common = useCommonStyles();
  const styles = useStyles();
  return (
    <div className={styles.tool}>
      <span className={styles.toolName}>{name}</span>
      <span className={common.column}>
        {info ? (
          <>
            <Body1>
              {info.version ?? 'Version unknown'}
              <Badge appearance="tint" size="small" style={{ marginLeft: '8px' }}>
                {info.source === 'app' ? 'Managed by Ritsu' : 'Found on PATH'}
              </Badge>
            </Body1>
            <span className={`${common.muted} ${common.monospace} ${styles.path}`} title={info.path}>
              {info.path}
            </span>
          </>
        ) : (
          <Body1 className={common.muted}>Not installed</Body1>
        )}
      </span>
      {info ? null : (
        <Button
          appearance="primary"
          size="small"
          disabled={busy}
          icon={<CloudArrowDown20Regular />}
          onClick={() => onInstall(kind)}
        >
          Download
        </Button>
      )}
    </div>
  );
}

function EngineSection() {
  const common = useCommonStyles();
  const styles = useStyles();
  const { snapshot, engineProgress, notify, report, refreshSnapshot } = useRitsu();
  const [checking, setChecking] = useState(false);
  const engine = snapshot!.engine;
  const progress = runningProgress(engineProgress);

  const install = async (kind: EngineKind) => {
    try {
      await api.engineInstall(kind);
    } catch (error) {
      report(error);
    }
  };

  const check = async () => {
    setChecking(true);
    try {
      const latest = await api.engineCheckUpdates();
      if (latest) {
        notify(`A newer yt-dlp is available: ${latest}`, 'info');
      } else {
        notify('yt-dlp is up to date', 'success');
      }
      await refreshSnapshot();
    } catch (error) {
      report(error);
    } finally {
      setChecking(false);
    }
  };

  const percent =
    progress?.phase === 'download' && progress.total ? Math.min(1, progress.received / progress.total) : undefined;

  return (
    <Section title="Download engine">
      <Body1 className={common.muted}>
        Ritsu downloads with yt-dlp and converts to MP3 with ffmpeg. It fetches both into its own
        folder; copies already on the PATH are used too.
      </Body1>
      <div>
        <ToolRow
          name="yt-dlp"
          kind="ytdlp"
          info={engine.ytdlp}
          busy={Boolean(engine.busy)}
          onInstall={(kind) => void install(kind)}
        />
        <ToolRow
          name="ffmpeg"
          kind="ffmpeg"
          info={engine.ffmpeg}
          busy={Boolean(engine.busy)}
          onInstall={(kind) => void install(kind)}
        />
      </div>
      <div className={common.row}>
        <Button
          appearance="secondary"
          size="small"
          disabled={Boolean(engine.busy) || !engine.ytdlp}
          onClick={() => void install('ytdlp')}
        >
          Update yt-dlp
        </Button>
        <Button
          appearance="secondary"
          size="small"
          icon={checking ? <Spinner size="tiny" /> : <ArrowSync20Regular />}
          disabled={checking || Boolean(engine.busy) || !engine.ytdlp}
          onClick={() => void check()}
        >
          Check for updates
        </Button>
        {engine.ytdlpUpdate && (
          <Caption1 className={common.muted}>Newer version available: {engine.ytdlpUpdate}</Caption1>
        )}
      </div>
      {progress && (
        <div className={common.column}>
          <Body1>
            {PHRASES[progress.phase]} {progress.kind === 'ytdlp' ? 'yt-dlp' : 'ffmpeg'}
            {percent !== undefined
              ? `  ·  ${Math.round((progress?.received ?? 0) / 1048576)} of ${Math.round((progress?.total ?? 0) / 1048576)} MB`
              : ''}
          </Body1>
          <ProgressBar value={percent} />
        </div>
      )}
      {engine.lastError && <Body1 className={styles.problem}>{engine.lastError}</Body1>}
    </Section>
  );
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function BrowserSection() {
  const common = useCommonStyles();
  const styles = useStyles();
  const { snapshot, updateSettings, refreshSnapshot, report } = useRitsu();
  const savedIds = snapshot!.settings.chromeExtensionIds;
  const [ids, setIds] = useState(savedIds.join('\n'));

  useEffect(() => setIds(savedIds.join('\n')), [savedIds]);

  const parsedIds = ids
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const badId = parsedIds.find((id) => !CHROME_ID.test(id));

  const commitIds = () => {
    if (badId || sameIds(parsedIds, savedIds)) {
      return;
    }
    void updateSettings({ chromeExtensionIds: parsedIds }).catch(report);
  };

  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await refreshSnapshot();
    } catch (error) {
      report(error);
    }
  };

  const registration = snapshot!.registration;

  return (
    <Section title="Browser extension">
      <div className={common.row}>
        {registration.registered ? (
          <>
            <CheckmarkCircle16Filled className={styles.ok} />
            <Body1>Chrome and Firefox can connect to this app.</Body1>
          </>
        ) : (
          <>
            <ErrorCircle16Filled className={styles.problem} />
            <Body1>Not set up yet.</Body1>
          </>
        )}
      </div>
      {registration.problems.map((problem) => (
        <Body1 key={problem} className={styles.problem}>
          {problem}
        </Body1>
      ))}
      <Setting label="Host name" hint="What the extension looks for.">
        <span className={common.monospace}>{registration.hostName}</span>
      </Setting>
      <Setting
        label="Chrome extension ids"
        hint="One per line. Only needed for a copy of the extension whose id differs from the bundled one, such as a Web Store install."
      >
        <Field
          validationState={badId ? 'error' : 'none'}
          validationMessage={
            badId ? `"${badId}" is not a Chrome extension id (32 letters from a to p).` : undefined
          }
        >
          <Textarea
            aria-label="Chrome extension ids"
            resize="vertical"
            value={ids}
            onChange={(_, data) => setIds(data.value)}
            onBlur={commitIds}
          />
        </Field>
      </Setting>
      <Setting
        label="Keep registration up to date"
        hint="Registers again on every start, so it always points at the app that is running."
      >
        <Switch
          aria-label="Keep registration up to date"
          checked={snapshot!.settings.autoRegisterHost}
          onChange={(_, data) =>
            void updateSettings({ autoRegisterHost: data.checked }).catch(report)
          }
        />
      </Setting>
      <div className={common.row}>
        <Button appearance="secondary" onClick={() => void act(api.registerBrowser)}>
          Register again
        </Button>
        <Button appearance="secondary" onClick={() => void act(api.unregisterBrowser)}>
          Unregister
        </Button>
      </div>
    </Section>
  );
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1048576)} MB`;
}

/** Says where the update stands, and offers the next step. */
function UpdateStatus() {
  const common = useCommonStyles();
  const styles = useStyles();
  const { snapshot, update, checkForUpdate, installUpdate } = useRitsu();
  const development = snapshot!.app.dev;
  const busy =
    update.status === 'checking' ||
    update.status === 'downloading' ||
    update.status === 'installing';

  // In a row, so that the button keeps its own width inside the column.
  const check = (label: string) => (
    <div className={common.row}>
      <Button
        appearance="secondary"
        size="small"
        icon={update.status === 'checking' ? <Spinner size="tiny" /> : <ArrowSync20Regular />}
        disabled={busy}
        onClick={() => void checkForUpdate()}
      >
        {label}
      </Button>
    </div>
  );

  switch (update.status) {
    case 'idle':
      // Not "Check for updates": that is yt-dlp's button in the section above.
      return check('Check for a new version');
    case 'failed':
      return (
        <>
          <Body1 className={styles.problem}>{update.message}</Body1>
          {check('Try again')}
        </>
      );
    case 'checking':
      return check('Checking…');
    case 'current':
      return (
        <>
          <Body1>You have the newest version.</Body1>
          {check('Check again')}
        </>
      );
    case 'available': {
      const { info } = update;
      return (
        <>
          <Body1>
            Ritsu {info.version} is available.{info.date ? ` Published on ${info.date}.` : ''}
          </Body1>
          {info.notes && <Caption1 className={common.muted}>{info.notes}</Caption1>}
          {development ? (
            <Caption1 className={common.muted}>
              A development build is not updated. The release installers are under Releases on
              GitHub.
            </Caption1>
          ) : (
            <div className={common.row}>
              <Button
                appearance="primary"
                size="small"
                icon={<CloudArrowDown20Regular />}
                onClick={() => void installUpdate()}
              >
                Download and install
              </Button>
            </div>
          )}
        </>
      );
    }
    case 'downloading':
      return (
        <>
          <Body1>
            Downloading{' '}
            {update.total
              ? `(${megabytes(update.received)} of ${megabytes(update.total)})`
              : '…'}
          </Body1>
          <ProgressBar value={update.total ? Math.min(1, update.received / update.total) : undefined} />
        </>
      );
    case 'installing':
      return (
        <div className={common.row}>
          <Spinner size="tiny" />
          <Body1>Installing. Ritsu closes and comes back as the new version.</Body1>
        </div>
      );
  }
}

function AboutSection() {
  const common = useCommonStyles();
  const { snapshot, settings } = useRitsu();
  const change = useChange();
  const app = snapshot!.app;
  return (
    <Section title="About">
      <Setting label="Version" hint="A newer version is installed from here.">
        <Body1>
          Ritsu {app.version}
          {app.dev ? ' (development build)' : ''}
        </Body1>
        <UpdateStatus />
      </Setting>
      <Setting
        label="Look for updates"
        hint="Once, a few seconds after Ritsu starts. Nothing is downloaded until you ask for it."
      >
        <Switch
          aria-label="Look for updates automatically"
          checked={settings.checkForUpdates}
          onChange={(_, data) => void change({ checkForUpdates: data.checked })}
        />
      </Setting>
      <Setting label="Data folder" hint="Settings, the queue and the downloaded engine live here.">
        <span className={common.monospace}>{app.dataDir}</span>
      </Setting>
    </Section>
  );
}

/** All of the app's settings, in sections. */
export function SettingsView() {
  const common = useCommonStyles();
  const styles = useStyles();
  return (
    <div className={common.page}>
      <div className={common.pageHeader}>
        <Title2>Settings</Title2>
      </div>
      <div className={common.scroll}>
        <div className={styles.sections}>
          <LibrarySection />
          <AppearanceSection />
          <EngineSection />
          <BrowserSection />
          <AboutSection />
        </div>
      </div>
    </div>
  );
}

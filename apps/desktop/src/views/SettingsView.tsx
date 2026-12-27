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
  Play20Regular,
  Sparkle20Filled,
  Stop20Regular,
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
import { api, messageOf } from '../lib/api';
import { LAYOUT_TOKENS, renderLayout, validateLayout } from '../lib/layout';
import { useRitsu, DEFAULT_SETTINGS } from '../lib/ritsu';
import {
  OPERA_SINGLE_PROFILE,
  needsCookiesFile,
  normalizeServerUrl,
} from '../lib/youtubeSettings';
import type {
  AudioQuality,
  ComponentInfo,
  CookieBrowser,
  CookieMode,
  EngineKind,
  EngineProgress,
  JsRuntimeKind,
  PlayerStatus,
  PoPingResult,
  PoTokenMode,
  Settings,
  ThemeMode,
  YouTubeDiagnostics,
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

const JS_RUNTIME_LABEL: Record<JsRuntimeKind, string> = {
  deno: 'Deno',
  node: 'Node.js',
};

const BROWSERS: ReadonlyArray<{ value: CookieBrowser; label: string }> = [
  { value: 'firefox', label: 'Firefox (recommended)' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' },
  { value: 'brave', label: 'Brave' },
  { value: 'vivaldi', label: 'Vivaldi' },
  { value: 'opera', label: 'Opera' },
  { value: 'chromium', label: 'Chromium' },
];

function YouTubeSection() {
  const common = useCommonStyles();
  const styles = useStyles();
  const { settings, updateSettings, potProgress, setYoutubeWizardOpen, notify, report } =
    useRitsu();
  const change = useChange();
  const [diag, setDiag] = useState<YouTubeDiagnostics | null>(null);
  const yt = settings.youtubeCookies ?? DEFAULT_SETTINGS.youtubeCookies;
  const pot = settings.youtubePoToken ?? DEFAULT_SETTINGS.youtubePoToken;
  const [urlDraft, setUrlDraft] = useState(pot.externalUrl);
  const [ping, setPing] = useState<PoPingResult | null>(null);
  const [busyAction, setBusyAction] = useState<'ping' | 'start' | 'check' | null>(null);

  const loadDiag = () => {
    api
      .youtubeDiagnostics()
      .then(setDiag)
      .catch(() => {});
  };

  useEffect(() => {
    setUrlDraft((settings.youtubePoToken ?? DEFAULT_SETTINGS.youtubePoToken).externalUrl);
  }, [settings.youtubePoToken?.externalUrl]);

  useEffect(() => {
    loadDiag();
  }, [potProgress?.phase]);

  const pickCookiesFile = async () => {
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: 'Choose a cookies.txt file',
        filters: [{ name: 'Cookies file', extensions: ['txt'] }],
      });
      if (typeof picked === 'string') {
        await updateSettings({
          youtubeCookies: { ...yt, mode: 'file', filePath: picked },
        });
        const check = await api.youtubeCheckCookiesFile(picked);
        notify(check.message, check.ok ? 'success' : 'error');
      }
    } catch (error) {
      report(error);
    }
  };

  const commitExternalUrl = async (): Promise<boolean> => {
    const saved = settings.youtubePoToken ?? DEFAULT_SETTINGS.youtubePoToken;
    const trimmed = normalizeServerUrl(urlDraft);
    if (trimmed === null || trimmed === saved.externalUrl) {
      return true;
    }
    try {
      await updateSettings({
        youtubePoToken: { ...pot, externalUrl: trimmed },
      });
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  };

  const testPing = async (explicit?: string) => {
    setBusyAction('ping');
    try {
      setPing(await api.potPing(explicit));
    } catch (error) {
      setPing({ reachable: false, version: null, uptimeSec: null, error: messageOf(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const startPot = async () => {
    setBusyAction('start');
    try {
      const res = await api.potStart();
      setPing(res);
      loadDiag();
      notify(
        res.reachable ? 'PO Token server is running' : (res.error ?? 'Could not start server.'),
        res.reachable ? 'success' : 'error',
      );
    } catch (error) {
      report(error);
    } finally {
      setBusyAction(null);
    }
  };

  const stopPot = async () => {
    try {
      await api.potStop();
      setPing(null);
      loadDiag();
    } catch (error) {
      report(error);
    }
  };

  const potInfo = diag?.pot;
  const busyPot =
    potProgress !== null && potProgress.phase !== 'done' && potProgress.phase !== 'failed';
  const browserProfiles = diag?.profiles.filter((p) => p.browser === (yt.browser ?? 'firefox')) ?? [];

  return (
    <Section title="YouTube">
      <div className={common.row} style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Body1 className={common.muted}>
          Optional tools for YouTube bot checks, PO Tokens, and album pacing. SoundCloud is
          unaffected.
        </Body1>
        <Button
          appearance="primary"
          size="small"
          icon={<Sparkle20Filled />}
          onClick={() => setYoutubeWizardOpen(true)}
        >
          Open setup wizard…
        </Button>
      </div>

      <Setting
        label="Slow mode"
        hint="Wait 10–25 seconds between consecutive YouTube tracks and space out lookups so albums don't trip rate limits."
      >
        <Switch
          aria-label="YouTube slow mode"
          checked={settings.youtubeSlowMode}
          onChange={(_, data) => void change({ youtubeSlowMode: data.checked })}
        />
      </Setting>

      <Setting
        label="Cookies"
        hint="Pass browser cookies or a cookies.txt file to yt-dlp on YouTube to clear bot checks."
      >
        <div className={common.column} style={{ gap: '8px' }}>
          <Select
            aria-label="YouTube cookies mode"
            value={yt.mode}
            onChange={(_, data) => {
              const mode = data.value as CookieMode;
              // File mode is saved only with a file: none chosen yet, one is
              // asked for first, and cancelling leaves the mode as it was.
              if (needsCookiesFile(mode, yt.filePath)) {
                void pickCookiesFile();
                return;
              }
              const firstFirefox = diag?.profiles.find((p) => p.browser === 'firefox');
              void change({
                youtubeCookies: {
                  ...yt,
                  mode,
                  browser: mode === 'browser' ? (yt.browser ?? 'firefox') : yt.browser,
                  profile:
                    mode === 'browser'
                      ? (yt.profile ?? firstFirefox?.id ?? null)
                      : yt.profile,
                },
              });
            }}
          >
            <option value="off">Off (anonymous)</option>
            <option value="browser">From browser</option>
            <option value="file">From cookies.txt file</option>
          </Select>

          {yt.mode === 'browser' && (
            <>
              <div className={common.row}>
                <Select
                  className={common.grow}
                  aria-label="Cookie browser"
                  value={yt.browser ?? 'firefox'}
                  onChange={(_, data) => {
                    const browser = data.value as CookieBrowser;
                    const first = diag?.profiles.find((p) => p.browser === browser)?.id ?? null;
                    void change({
                      youtubeCookies: {
                        ...yt,
                        browser,
                        profile: first,
                        // A container is Firefox's alone: another browser would
                        // take the name for part of the profile.
                        container: browser === 'firefox' ? yt.container : null,
                      },
                    });
                  }}
                >
                  {BROWSERS.map((b) => (
                    <option key={b.value} value={b.value}>
                      {b.label}
                    </option>
                  ))}
                </Select>
                {browserProfiles.length > 0 && (
                  <Select
                    className={common.grow}
                    aria-label="Browser profile"
                    value={yt.profile ?? browserProfiles[0]?.id ?? ''}
                    onChange={(_, data) =>
                      void change({
                        youtubeCookies: { ...yt, profile: data.value },
                      })
                    }
                  >
                    {browserProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                        {p.isDefault ? ' (default)' : ''}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
              {yt.browser === 'opera' && (
                <Caption1 className={common.muted}>{OPERA_SINGLE_PROFILE}</Caption1>
              )}
              {(yt.browser ?? 'firefox') !== 'firefox' && (
                <Caption1 className={common.muted}>
                  Chrome 127+ and recent Edge use Windows App-Bound Encryption — if reading fails,
                  use a cookies.txt file instead.
                </Caption1>
              )}
            </>
          )}

          {yt.mode === 'file' && (
            <div className={common.row}>
              <Input
                className={common.grow}
                readOnly
                aria-label="cookies.txt path"
                placeholder="Choose a cookies.txt file"
                value={yt.filePath ?? ''}
              />
              <Button icon={<Folder20Regular />} onClick={() => void pickCookiesFile()}>
                Browse…
              </Button>
            </div>
          )}
        </div>
      </Setting>

      <Setting
        label="PO Token generator"
        hint={
          diag?.jsRuntime
            ? `JS runtime detected: ${JS_RUNTIME_LABEL[diag.jsRuntime.kind]} ${diag.jsRuntime.version}.`
            : 'Optional bgutil provider for YouTube PO Tokens (Node 22+ or external server).'
        }
      >
        <div className={common.column} style={{ gap: '8px' }}>
          <Select
            aria-label="PO Token mode"
            value={pot.mode}
            onChange={(_, data) => {
              setPing(null);
              void change({
                youtubePoToken: { ...pot, mode: data.value as PoTokenMode },
              });
            }}
          >
            <option value="off">Off</option>
            <option value="managedNode">Built-in Node server</option>
            <option value="external">External server URL</option>
          </Select>

          {pot.mode === 'managedNode' && (
            <>
              <div className={common.row} style={{ flexWrap: 'wrap' }}>
                {potInfo?.managedRunning && (
                  <Badge appearance="tint" color="success" size="small">
                    Running · {potInfo.managedUrl}
                  </Badge>
                )}
                {(!potInfo?.serverInstalled || !potInfo.pluginInstalled) && (
                  <Button
                    appearance="primary"
                    size="small"
                    icon={<CloudArrowDown20Regular />}
                    disabled={busyPot || !diag?.node?.supported || !diag?.npmAvailable}
                    onClick={() => void api.potInstallServer().catch(report)}
                  >
                    Install server
                  </Button>
                )}
                {potInfo?.serverInstalled && !potInfo.managedRunning && (
                  <Button
                    appearance="secondary"
                    size="small"
                    icon={busyAction === 'start' ? <Spinner size="tiny" /> : <Play20Regular />}
                    disabled={busyAction !== null || busyPot}
                    onClick={() => void startPot()}
                  >
                    Start server
                  </Button>
                )}
                {potInfo?.managedRunning && (
                  <Button
                    appearance="secondary"
                    size="small"
                    icon={<Stop20Regular />}
                    onClick={() => void stopPot()}
                  >
                    Stop server
                  </Button>
                )}
              </div>
              {busyPot && potProgress && (
                <div className={common.column} style={{ gap: '4px' }}>
                  <Caption1 className={common.muted}>
                    {potProgress.message ?? 'Setting up PO Token server…'}
                  </Caption1>
                  <ProgressBar />
                </div>
              )}
              {potInfo?.lastError && !busyPot && (
                <Caption1 className={styles.problem}>{potInfo.lastError}</Caption1>
              )}
            </>
          )}

          {pot.mode === 'external' && (
            <>
              <div className={common.row}>
                <Input
                  className={common.grow}
                  aria-label="External PO Token server URL"
                  value={urlDraft}
                  onChange={(_, data) => setUrlDraft(data.value)}
                  onBlur={() => void commitExternalUrl()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      void commitExternalUrl();
                    }
                  }}
                />
                <Button
                  appearance="secondary"
                  size="small"
                  icon={busyAction === 'ping' ? <Spinner size="tiny" /> : <ArrowSync20Regular />}
                  disabled={busyAction !== null}
                  onClick={() => {
                    void commitExternalUrl().then((ok) => {
                      if (ok) {
                        void testPing(urlDraft);
                      }
                    });
                  }}
                >
                  Test
                </Button>
              </div>
              {ping && (
                <Caption1 className={ping.reachable ? styles.ok : styles.problem}>
                  {ping.reachable
                    ? `Connected · bgutil ${ping.version ?? 'ready'}`
                    : (ping.error ?? 'Could not connect.')}
                </Caption1>
              )}
              {!potInfo?.pluginInstalled && (
                <div className={common.row}>
                  <Button
                    appearance="secondary"
                    size="small"
                    icon={<CloudArrowDown20Regular />}
                    disabled={busyPot}
                    onClick={() => void api.potInstallPlugin().catch(report)}
                  >
                    Install yt-dlp plugin
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </Setting>
    </Section>
  );
}

function AboutSection() {
  const common = useCommonStyles();
  const { snapshot, settings, openWhatsNew } = useRitsu();
  const change = useChange();
  const app = snapshot!.app;
  return (
    <Section title="About">
      <Setting label="Version" hint="A newer version is installed from here.">
        <div className={common.row} style={{ flexWrap: 'wrap' }}>
          <Body1>
            Ritsu {app.version}
            {app.dev ? ' (development build)' : ''}
          </Body1>
          <Button appearance="secondary" size="small" onClick={() => openWhatsNew(true)}>
            What&apos;s new
          </Button>
        </div>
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
          <YouTubeSection />
          <BrowserSection />
          <AboutSection />
        </div>
      </div>
    </div>
  );
}

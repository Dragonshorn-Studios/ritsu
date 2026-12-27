import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import {
  CheckmarkCircle16Filled,
  CheckmarkCircle20Regular,
  CloudArrowDown20Regular,
  Copy16Regular,
  ErrorCircle16Filled,
  Folder20Regular,
  GlobePerson20Regular,
  Key20Regular,
  Play20Regular,
  ShieldCheckmark20Regular,
  Sparkle20Filled,
  Stop20Regular,
  Timer20Regular,
  Wrench20Regular,
} from '@fluentui/react-icons';
import {
  Badge,
  Body2,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  ProgressBar,
  Select,
  Spinner,
  Switch,
  makeStyles,
  mergeClasses,
  shorthands,
  tokens,
} from '@fluentui/react-components';

import { api, messageOf } from '../lib/api';
import { useRitsu, DEFAULT_SETTINGS } from '../lib/ritsu';
import type {
  CookieBrowser,
  CookiesFileCheck,
  JsRuntimeInfo,
  JsRuntimeKind,
  PoPingResult,
  PoTokenMode,
  PotPhase,
  Settings,
  YouTubeCookies,
  YouTubeDiagnostics,
  YouTubeTestResult,
} from '../lib/types';
import { OPERA_SINGLE_PROFILE, stopServerOnWizardClose } from '../lib/youtubeSettings';
import { useCommonStyles } from './styles';

const STEPS = [
  { id: 0, title: 'Overview', subtitle: 'Check this PC' },
  { id: 1, title: 'Slow mode', subtitle: 'Pace album downloads' },
  { id: 2, title: 'Cookies', subtitle: 'Browser or cookies.txt' },
  { id: 3, title: 'PO Token', subtitle: 'Node or external server' },
  { id: 4, title: 'Verify', subtitle: 'Test & finish' },
] as const;

const BROWSERS: ReadonlyArray<{ value: CookieBrowser; label: string }> = [
  { value: 'firefox', label: 'Firefox (recommended — works while open)' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'edge', label: 'Edge' },
  { value: 'brave', label: 'Brave' },
  { value: 'vivaldi', label: 'Vivaldi' },
  { value: 'opera', label: 'Opera' },
  { value: 'chromium', label: 'Chromium' },
];

const DOCKER_CMD =
  'docker run --name bgutil-provider -d --init -p 127.0.0.1:4416:4416 brainicism/bgutil-ytdlp-pot-provider';

const JS_RUNTIME_LABEL: Record<JsRuntimeKind, string> = {
  deno: 'Deno',
  node: 'Node.js',
};

/** A runtime that is on PATH but does not run, if there is one: it is not "not installed". */
function brokenRuntime(diagnostics: YouTubeDiagnostics | null): JsRuntimeInfo | null {
  return [diagnostics?.deno, diagnostics?.node].find((runtime) => runtime?.problem) ?? null;
}

/** What to say of the Node.js the machine has, when the built-in server needs it. */
function nodeLine(diagnostics: YouTubeDiagnostics | null): string {
  const node = diagnostics?.node;
  if (!node) {
    return 'Not found on PATH';
  }
  if (node.problem) {
    return `On PATH, but ${node.problem}`;
  }
  return node.supported ? node.version : `${node.version} (needs 22+)`;
}

const POT_PHASE_TEXT: Record<PotPhase, string> = {
  download: 'Downloading',
  verify: 'Verifying',
  extract: 'Unpacking',
  npm: 'Installing Node packages (npm ci)',
  build: 'Compiling server (tsc)',
  done: 'Ready',
  failed: 'Failed',
};

const useStyles = makeStyles({
  surface: {
    maxWidth: '780px',
    width: '100%',
  },
  body: {
    display: 'grid',
    gridTemplateColumns: '196px 1fr',
    gap: '20px',
    height: '450px',
    minHeight: 0,
    overflow: 'hidden',
  },
  rail: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minHeight: 0,
    overflowY: 'auto',
    paddingRight: '12px',
    ...shorthands.borderRight('1px', 'solid', 'var(--stroke)'),
  },
  railItem: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    ...shorthands.padding('9px', '10px'),
    ...shorthands.borderRadius('6px'),
    ...shorthands.border('1px', 'solid', 'transparent'),
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': {
      backgroundColor: 'var(--layer)',
    },
  },
  railActive: {
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', tokens.colorBrandStroke1),
  },
  railNum: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    flexShrink: 0,
    ...shorthands.borderRadius('11px'),
    fontSize: '12px',
    fontWeight: 600,
    backgroundColor: 'var(--card)',
    color: 'var(--text-secondary)',
  },
  railNumActive: {
    backgroundColor: tokens.colorBrandBackground,
    color: tokens.colorNeutralForegroundOnBrand,
  },
  railDone: {
    color: '#6bbe45',
    display: 'flex',
    alignItems: 'center',
  },
  railText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  railTitle: {
    fontSize: '13px',
    fontWeight: 600,
    lineHeight: '16px',
  },
  railSub: {
    fontSize: '11px',
    color: 'var(--text-secondary)',
    lineHeight: '14px',
  },
  pane: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    minWidth: 0,
    overflowY: 'auto',
    paddingRight: '4px',
  },
  hero: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '12px',
    ...shorthands.padding('14px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: tokens.colorBrandBackground2,
    ...shorthands.border('1px', 'solid', tokens.colorBrandStroke1),
  },
  heroIcon: {
    color: tokens.colorBrandForeground1,
    flexShrink: 0,
    marginTop: '2px',
  },
  statusGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: '10px',
  },
  statusCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    ...shorthands.padding('12px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
  },
  statusLabel: {
    fontSize: '11px',
    fontWeight: 600,
    color: 'var(--text-secondary)',
    textTransform: 'uppercase',
    letterSpacing: '0.03em',
  },
  optionList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  optionCard: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    ...shorthands.padding('12px', '14px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
    cursor: 'pointer',
    textAlign: 'left',
    color: 'inherit',
    width: '100%',
    ':hover': {
      backgroundColor: 'var(--card)',
    },
  },
  optionSelected: {
    ...shorthands.border('1px', 'solid', tokens.colorBrandStroke1),
    backgroundColor: tokens.colorBrandBackground2,
  },
  radioDot: {
    width: '16px',
    height: '16px',
    flexShrink: 0,
    marginTop: '2px',
    ...shorthands.borderRadius('8px'),
    ...shorthands.border('2px', 'solid', 'var(--text-secondary)'),
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioDotActive: {
    ...shorthands.border('2px', 'solid', tokens.colorBrandForeground1),
  },
  radioFill: {
    width: '8px',
    height: '8px',
    ...shorthands.borderRadius('4px'),
    backgroundColor: tokens.colorBrandForeground1,
  },
  subPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    ...shorthands.padding('12px', '14px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
  },
  calloutWarn: {
    ...shorthands.padding('8px', '10px'),
    ...shorthands.borderRadius('6px'),
    backgroundColor: 'var(--card)',
    ...shorthands.borderLeft('3px', 'solid', tokens.colorPaletteYellowForeground1),
    fontSize: '12px',
    color: 'var(--text-secondary)',
  },
  codeBox: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    ...shorthands.padding('8px', '10px'),
    ...shorthands.borderRadius('6px'),
    backgroundColor: 'var(--card)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
  },
  ok: { color: '#6bbe45' },
  problem: { color: tokens.colorPaletteRedForeground1 },
  checksList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  checkRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    ...shorthands.padding('10px', '12px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: '8px',
  },
});

function cloneSettings(source: Settings): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...source,
    youtubeCookies: { ...DEFAULT_SETTINGS.youtubeCookies, ...(source.youtubeCookies ?? {}) },
    youtubePoToken: { ...DEFAULT_SETTINGS.youtubePoToken, ...(source.youtubePoToken ?? {}) },
  };
}

export interface YouTubeWizardProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Guided Fluent-themed setup wizard for YouTube access: Slow mode, JS runtime,
 * Browser cookies / cookies.txt, and PO Token generator (managed Node server
 * or external server), ending with a live YouTube extraction check.
 */
export function YouTubeWizard({ open: isOpen, onClose }: YouTubeWizardProps) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { settings, updateSettings, potProgress, notify, report } = useRitsu();

  const [step, setStep] = useState(0);
  const safeSettings = {
    ...DEFAULT_SETTINGS,
    ...settings,
    youtubeCookies: { ...DEFAULT_SETTINGS.youtubeCookies, ...(settings.youtubeCookies ?? {}) },
    youtubePoToken: { ...DEFAULT_SETTINGS.youtubePoToken, ...(settings.youtubePoToken ?? {}) },
  };
  const [draft, setDraft] = useState<Settings>(() => cloneSettings(safeSettings));
  const [diagnostics, setDiagnostics] = useState<YouTubeDiagnostics | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [cookiesCheck, setCookiesCheck] = useState<CookiesFileCheck | null>(null);
  const [pingResult, setPingResult] = useState<PoPingResult | null>(null);
  const [pinging, setPinging] = useState(false);
  const [startingPot, setStartingPot] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testUrl, setTestUrl] = useState('');
  const [testResult, setTestResult] = useState<YouTubeTestResult | null>(null);
  const [saving, setSaving] = useState(false);

  const refreshDiagnostics = async () => {
    setLoadingDiag(true);
    try {
      setDiagnostics(await api.youtubeDiagnostics());
    } catch (error) {
      report(error);
    } finally {
      setLoadingDiag(false);
    }
  };

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setStep(0);
    setDraft(cloneSettings(safeSettings));
    setCookiesCheck(null);
    setPingResult(null);
    setTestResult(null);
    void refreshDiagnostics();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && potProgress?.phase === 'done') {
      void refreshDiagnostics();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, potProgress?.phase]);

  // A test says something about the settings it was run on: change any of
  // them and it no longer applies.
  useEffect(() => {
    setTestResult(null);
  }, [draft]);

  if (!isOpen) {
    return null;
  }

  const busyPot =
    potProgress !== null && potProgress.phase !== 'done' && potProgress.phase !== 'failed';
  const broken = brokenRuntime(diagnostics);

  const pickCookiesFile = async () => {
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: 'Choose a cookies.txt file',
        filters: [{ name: 'Cookies file', extensions: ['txt'] }],
      });
      if (typeof picked === 'string') {
        setDraft((cur) => ({
          ...cur,
          youtubeCookies: { ...cur.youtubeCookies, filePath: picked },
        }));
        const check = await api.youtubeCheckCookiesFile(picked);
        setCookiesCheck(check);
      }
    } catch (error) {
      report(error);
    }
  };

  const checkCookiesPath = async (path: string) => {
    if (!path.trim()) {
      setCookiesCheck(null);
      return;
    }
    try {
      setCookiesCheck(await api.youtubeCheckCookiesFile(path));
    } catch (error) {
      setCookiesCheck({ ok: false, youtubeCookies: 0, message: messageOf(error) });
    }
  };

  const installPlugin = async () => {
    try {
      await api.potInstallPlugin();
    } catch (error) {
      report(error);
    }
  };

  const installServer = async () => {
    try {
      await api.potInstallServer();
    } catch (error) {
      report(error);
    }
  };

  const startManagedServer = async () => {
    setStartingPot(true);
    try {
      const res = await api.potStart();
      setPingResult(res);
      await refreshDiagnostics();
      if (res.reachable) {
        notify(`PO Token server is running (bgutil ${res.version ?? 'ready'})`, 'success');
      } else {
        notify(res.error ?? 'Could not start PO Token server.', 'error');
      }
    } catch (error) {
      report(error);
    } finally {
      setStartingPot(false);
    }
  };

  const stopManagedServer = async () => {
    try {
      await api.potStop();
      setPingResult(null);
      await refreshDiagnostics();
    } catch (error) {
      report(error);
    }
  };

  const testExternalPing = async () => {
    setPinging(true);
    try {
      setPingResult(await api.potPing(draft.youtubePoToken.externalUrl));
    } catch (error) {
      setPingResult({
        reachable: false,
        version: null,
        uptimeSec: null,
        error: messageOf(error),
      });
    } finally {
      setPinging(false);
    }
  };

  /** The draft's cookies as they leave the wizard: a container name is kept as typed while it is edited. */
  const settledCookies = (): YouTubeCookies => ({
    ...draft.youtubeCookies,
    container: draft.youtubeCookies.container?.trim() || null,
  });

  const runVerification = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const candidate = { ...draft, youtubeCookies: settledCookies() };
      setTestResult(await api.youtubeTestSetup(candidate, testUrl.trim() || undefined));
      await refreshDiagnostics();
    } catch (error) {
      report(error);
    } finally {
      setTesting(false);
    }
  };

  const copyDocker = async () => {
    try {
      await navigator.clipboard.writeText(DOCKER_CMD);
      notify('Docker command copied to clipboard', 'info');
    } catch {
      notify('Could not copy to clipboard', 'error');
    }
  };

  const finish = async () => {
    setSaving(true);
    try {
      await updateSettings({
        youtubeSlowMode: draft.youtubeSlowMode,
        youtubeCookies: settledCookies(),
        youtubePoToken: draft.youtubePoToken,
      });
      notify('YouTube settings saved', 'success');
      onClose();
    } catch (error) {
      report(error);
    } finally {
      setSaving(false);
    }
  };

  const setCookieMode = (mode: YouTubeCookies['mode']) => {
    setDraft((cur) => {
      const profiles = diagnostics?.profiles ?? [];
      let browser = cur.youtubeCookies.browser;
      let profile = cur.youtubeCookies.profile;
      if (mode === 'browser' && !browser) {
        const firstFirefox = profiles.find((p) => p.browser === 'firefox');
        const firstAny = profiles[0];
        if (firstFirefox) {
          browser = 'firefox';
          profile = firstFirefox.id;
        } else if (firstAny) {
          browser = firstAny.browser;
          profile = firstAny.id;
        } else {
          browser = 'firefox';
        }
      }
      return {
        ...cur,
        youtubeCookies: { ...cur.youtubeCookies, mode, browser, profile },
      };
    });
  };

  const setPotMode = (mode: PoTokenMode) => {
    setPingResult(null);
    setDraft((cur) => ({
      ...cur,
      youtubePoToken: { ...cur.youtubePoToken, mode },
    }));
  };

  const browserProfiles = (diagnostics?.profiles ?? []).filter(
    (p) => p.browser === (draft.youtubeCookies.browser ?? 'firefox'),
  );
  const isChromium = (draft.youtubeCookies.browser ?? 'firefox') !== 'firefox';
  const pot = diagnostics?.pot;

  /** Closes the wizard without saving what was chosen in it. */
  const close = () => {
    // A server started here for a draft that is not saved would run on with
    // no saved setting asking for it, and no button left to stop it.
    if (stopServerOnWizardClose(safeSettings.youtubePoToken.mode, pot?.managedRunning ?? false, busyPot)) {
      void api.potStop().catch(report);
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        // An install goes on in the background and loses nothing by the wizard
        // being closed, so only a save or a test in flight keeps it open: a
        // test may be starting the server, and a close must come after it.
        if (!data.open && !saving && !testing) {
          close();
        }
      }}
    >
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>
            <div className={common.row}>
              <Sparkle20Filled style={{ color: tokens.colorBrandForeground1 }} />
              <span>YouTube setup wizard</span>
            </div>
          </DialogTitle>
          <DialogContent>
            <div className={styles.body}>
              <nav className={styles.rail} aria-label="YouTube setup steps">
                {STEPS.map((item) => {
                  const active = step === item.id;
                  const passed = step > item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={mergeClasses(styles.railItem, active && styles.railActive)}
                      aria-current={active ? 'step' : undefined}
                      onClick={() => setStep(item.id)}
                    >
                      <span
                        className={mergeClasses(
                          styles.railNum,
                          active && styles.railNumActive,
                        )}
                      >
                        {passed ? (
                          <span className={styles.railDone}>
                            <CheckmarkCircle16Filled />
                          </span>
                        ) : (
                          item.id + 1
                        )}
                      </span>
                      <span className={styles.railText}>
                        <span className={styles.railTitle}>{item.title}</span>
                        <span className={styles.railSub}>{item.subtitle}</span>
                      </span>
                    </button>
                  );
                })}
              </nav>

              <div className={styles.pane}>
                {step === 0 && (
                  <>
                    <div className={styles.hero}>
                      <ShieldCheckmark20Regular className={styles.heroIcon} />
                      <div className={common.column} style={{ gap: '4px' }}>
                        <Body2>
                          <strong>Keep YouTube downloads reliable</strong>
                        </Body2>
                        <Caption1>
                          YouTube occasionally asks for bot verification, PO tokens, or slower
                          request pacing — especially on full albums. Everything you configure here
                          applies to YouTube only and never affects SoundCloud.
                        </Caption1>
                      </div>
                    </div>

                    <Body2>
                      <strong>What Ritsu found on this computer</strong>
                    </Body2>
                    <div className={styles.statusGrid}>
                      <div className={styles.statusCard}>
                        <span className={styles.statusLabel}>JavaScript runtime</span>
                        <Body2>
                          {loadingDiag ? (
                            <Spinner size="tiny" />
                          ) : diagnostics?.jsRuntime ? (
                            `${JS_RUNTIME_LABEL[diagnostics.jsRuntime.kind]} ${diagnostics.jsRuntime.version}`
                          ) : broken ? (
                            `${JS_RUNTIME_LABEL[broken.kind]} installed, but it does not run`
                          ) : (
                            'None detected'
                          )}
                        </Body2>
                        <Caption1 className={common.muted}>
                          {diagnostics?.jsRuntime
                            ? 'Passed to yt-dlp automatically.'
                            : broken
                              ? broken.problem
                              : 'Node 22+ or Deno 2.3+ recommended.'}
                        </Caption1>
                      </div>

                      <div className={styles.statusCard}>
                        <span className={styles.statusLabel}>Browser profiles</span>
                        <Body2>
                          {loadingDiag
                            ? '…'
                            : `${diagnostics?.profiles.filter((p) => p.browser === 'firefox').length ?? 0} Firefox · ${diagnostics?.profiles.filter((p) => p.browser !== 'firefox').length ?? 0} other`}
                        </Body2>
                        <Caption1 className={common.muted}>
                          Firefox works even while open.
                        </Caption1>
                      </div>

                      <div className={styles.statusCard}>
                        <span className={styles.statusLabel}>PO Token generator</span>
                        <Body2>
                          {pot?.managedRunning
                            ? 'Running locally'
                            : pot?.serverInstalled
                              ? 'Server installed'
                              : pot?.pluginInstalled
                                ? 'Plugin ready'
                                : 'Not set up yet'}
                        </Body2>
                        <Caption1 className={common.muted}>
                          bgutil {pot?.pinnedVersion ?? '2.0.2'}
                        </Caption1>
                      </div>
                    </div>
                  </>
                )}

                {step === 1 && (
                  <>
                    <Body2>
                      <strong>Pace requests with YouTube slow mode</strong>
                    </Body2>
                    <Caption1 className={common.muted}>
                      Downloading a full album back-to-back is the fastest way to trigger
                      YouTube&apos;s bot check. Slow mode waits 10–25 seconds between consecutive
                      YouTube tracks and spaces out lookups, with a live countdown in the queue and
                      instant cancel.
                    </Caption1>
                    <div className={styles.subPanel}>
                      <div className={common.row} style={{ justifyContent: 'space-between' }}>
                        <div className={common.row}>
                          <Timer20Regular />
                          <div className={common.column} style={{ gap: '2px' }}>
                            <Body2>
                              <strong>Enable YouTube slow mode</strong>
                            </Body2>
                            <Caption1 className={common.muted}>
                              Recommended when downloading playlists or full albums.
                            </Caption1>
                          </div>
                        </div>
                        <Switch
                          aria-label="Enable YouTube slow mode"
                          checked={draft.youtubeSlowMode}
                          onChange={(_, data) =>
                            setDraft((cur) => ({ ...cur, youtubeSlowMode: data.checked }))
                          }
                        />
                      </div>
                    </div>

                    <div className={styles.subPanel}>
                      <div className={common.row}>
                        <Wrench20Regular />
                        <div className={common.column} style={{ gap: '2px' }}>
                          <Body2>
                            <strong>JavaScript runtime for yt-dlp</strong>
                          </Body2>
                          <Caption1 className={common.muted}>
                            {diagnostics?.jsRuntime
                              ? `Ritsu detected ${JS_RUNTIME_LABEL[diagnostics.jsRuntime.kind]} ${diagnostics.jsRuntime.version} and passes it to yt-dlp automatically on YouTube.`
                              : broken
                                ? `${JS_RUNTIME_LABEL[broken.kind]} is installed but does not run (${broken.problem}). Reinstall it, or install the other one.`
                                : 'No Deno 2.3+ or Node.js 22+ was found on PATH. Installing Node.js LTS unlocks both yt-dlp JS challenges and the built-in PO Token server.'}
                          </Caption1>
                        </div>
                      </div>
                    </div>
                  </>
                )}

                {step === 2 && (
                  <>
                    <Body2>
                      <strong>Sign-in / Cookies (optional)</strong>
                    </Body2>
                    <Caption1 className={common.muted}>
                      When YouTube asks to confirm you&apos;re not a bot, cookies from a browser
                      where you&apos;re signed in to YouTube usually clear it right away. Cookies
                      stay strictly on your PC.
                    </Caption1>

                    <div className={styles.optionList} role="radiogroup" aria-label="Cookie source">
                      {(
                        [
                          {
                            mode: 'off' as const,
                            title: 'No cookies (anonymous)',
                            desc: 'Default. Works on most networks unless YouTube flags your IP.',
                          },
                          {
                            mode: 'browser' as const,
                            title: 'Read cookies from a browser',
                            desc: 'Best with Firefox (works while open). Chrome/Edge are blocked on Windows by App-Bound Encryption.',
                          },
                          {
                            mode: 'file' as const,
                            title: 'Use a cookies.txt file',
                            desc: 'Works with Chrome, Edge, Brave, or Firefox without closing your browser.',
                          },
                        ]
                      ).map((opt) => {
                        const selected = draft.youtubeCookies.mode === opt.mode;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={mergeClasses(
                              styles.optionCard,
                              selected && styles.optionSelected,
                            )}
                            onClick={() => setCookieMode(opt.mode)}
                          >
                            <span
                              className={mergeClasses(
                                styles.radioDot,
                                selected && styles.radioDotActive,
                              )}
                            >
                              {selected && <span className={styles.radioFill} />}
                            </span>
                            <div className={common.column} style={{ gap: '2px' }}>
                              <Body2>
                                <strong>{opt.title}</strong>
                              </Body2>
                              <Caption1 className={common.muted}>{opt.desc}</Caption1>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {draft.youtubeCookies.mode === 'browser' && (
                      <div className={styles.subPanel}>
                        <Field label="Browser">
                          <Select
                            aria-label="Browser"
                            value={draft.youtubeCookies.browser ?? 'firefox'}
                            onChange={(_, data) => {
                              const nextBrowser = data.value as CookieBrowser;
                              const first =
                                diagnostics?.profiles.find((p) => p.browser === nextBrowser)?.id ??
                                null;
                              setDraft((cur) => ({
                                ...cur,
                                youtubeCookies: {
                                  ...cur.youtubeCookies,
                                  browser: nextBrowser,
                                  profile: first,
                                  container: nextBrowser === 'firefox' ? cur.youtubeCookies.container : null,
                                },
                              }));
                            }}
                          >
                            {BROWSERS.map((b) => (
                              <option key={b.value} value={b.value}>
                                {b.label}
                              </option>
                            ))}
                          </Select>
                        </Field>

                            {browserProfiles.length > 0 && (
                              <Field label="Profile" hint="Detected automatically on this PC.">
                                <Select
                                  aria-label="Browser profile"
                                  value={
                                    draft.youtubeCookies.profile ?? browserProfiles[0]?.id ?? ''
                                  }
                                  onChange={(_, data) =>
                                    setDraft((cur) => ({
                                      ...cur,
                                      youtubeCookies: {
                                        ...cur.youtubeCookies,
                                        profile: data.value,
                                      },
                                    }))
                                  }
                                >
                                  {browserProfiles.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      {p.label}
                                      {p.isDefault ? ' (default)' : ''}
                                    </option>
                                  ))}
                                </Select>
                              </Field>
                            )}

                        {(draft.youtubeCookies.browser ?? 'firefox') === 'opera' && (
                          <Caption1 className={common.muted}>{OPERA_SINGLE_PROFILE}</Caption1>
                        )}

                        {!isChromium && (
                          <Field
                            label="Firefox container (optional)"
                            hint="Leave blank for default, or type 'none' to exclude containers."
                          >
                            <Input
                              aria-label="Firefox container"
                              placeholder="Optional container name"
                              value={draft.youtubeCookies.container ?? ''}
                              onChange={(_, data) =>
                                // Kept as typed, so a space can be entered in a
                                // container's name; it is trimmed when settings leave.
                                setDraft((cur) => ({
                                  ...cur,
                                  youtubeCookies: {
                                    ...cur.youtubeCookies,
                                    container: data.value || null,
                                  },
                                }))
                              }
                            />
                          </Field>
                        )}

                        {isChromium && (
                          <div className={styles.calloutWarn}>
                            Chrome 127+ and recent Edge encrypt cookies with Windows App-Bound
                            Encryption and lock the database while open. If yt-dlp cannot decrypt
                            them, switch to <strong>Use a cookies.txt file</strong> instead.
                          </div>
                        )}
                      </div>
                    )}

                    {draft.youtubeCookies.mode === 'file' && (
                      <div className={styles.subPanel}>
                        <Field label="cookies.txt file">
                          <div className={common.row}>
                            <Input
                              className={common.grow}
                              readOnly
                              aria-label="cookies.txt file"
                              placeholder="No file chosen yet"
                              value={draft.youtubeCookies.filePath ?? ''}
                            />
                            <Button
                              icon={<Folder20Regular />}
                              onClick={() => void pickCookiesFile()}
                            >
                              Browse…
                            </Button>
                            {draft.youtubeCookies.filePath && (
                              <Button
                                appearance="secondary"
                                onClick={() =>
                                  void checkCookiesPath(draft.youtubeCookies.filePath ?? '')
                                }
                              >
                                Check
                              </Button>
                            )}
                          </div>
                        </Field>

                        {cookiesCheck && (
                          <div className={common.row}>
                            {cookiesCheck.ok ? (
                              <CheckmarkCircle16Filled className={styles.ok} />
                            ) : (
                              <ErrorCircle16Filled className={styles.problem} />
                            )}
                            <Caption1 className={cookiesCheck.ok ? undefined : styles.problem}>
                              {cookiesCheck.message}
                            </Caption1>
                          </div>
                        )}

                        <Caption1 className={common.muted}>
                          Tip: open a private/incognito window, sign in to YouTube, export{' '}
                          <code>cookies.txt</code> (e.g. with <em>Get cookies.txt LOCALLY</em>),
                          then close that private window so YouTube doesn&apos;t rotate the session.
                        </Caption1>
                      </div>
                    )}
                  </>
                )}

                {step === 3 && (
                  <>
                    <Body2>
                      <strong>PO Token generator (optional)</strong>
                    </Body2>
                    <Caption1 className={common.muted}>
                      Generates BotGuard Proof-of-Origin tokens so yt-dlp can fetch formats that
                      YouTube restricts on anonymous clients. Powered by{' '}
                      <code>Brainicism/bgutil-ytdlp-pot-provider</code>.
                    </Caption1>

                    <div className={styles.optionList} role="radiogroup" aria-label="PO Token mode">
                      {(
                        [
                          {
                            mode: 'off' as const,
                            title: 'Off',
                            desc: 'Skip PO Token generation (fastest when YouTube is not asking for tokens).',
                          },
                          {
                            mode: 'managedNode' as const,
                            title: 'Built-in Node.js server (managed by Ritsu)',
                            desc: 'Ritsu downloads, builds, and runs bgutil locally on 127.0.0.1 and stops it when Ritsu exits.',
                          },
                          {
                            mode: 'external' as const,
                            title: 'External server URL',
                            desc: 'Connect to a Docker container, local service, or LAN bgutil server.',
                          },
                        ]
                      ).map((opt) => {
                        const selected = draft.youtubePoToken.mode === opt.mode;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={mergeClasses(
                              styles.optionCard,
                              selected && styles.optionSelected,
                            )}
                            onClick={() => setPotMode(opt.mode)}
                          >
                            <span
                              className={mergeClasses(
                                styles.radioDot,
                                selected && styles.radioDotActive,
                              )}
                            >
                              {selected && <span className={styles.radioFill} />}
                            </span>
                            <div className={common.column} style={{ gap: '2px' }}>
                              <Body2>
                                <strong>{opt.title}</strong>
                              </Body2>
                              <Caption1 className={common.muted}>{opt.desc}</Caption1>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {draft.youtubePoToken.mode === 'managedNode' && (
                      <div className={styles.subPanel}>
                        <div className={common.row} style={{ justifyContent: 'space-between' }}>
                          <div className={common.row}>
                            <Key20Regular />
                            <Body2>Node.js: {nodeLine(diagnostics)}</Body2>
                          </div>
                          {pot?.managedRunning && (
                            <Badge appearance="tint" color="success" size="small">
                              Running · {pot.managedUrl}
                            </Badge>
                          )}
                        </div>

                        {(!diagnostics?.node || !diagnostics.node.supported) && (
                          <div className={styles.calloutWarn}>
                            {diagnostics?.node?.problem ? (
                              <>
                                Node.js is installed but does not run, so the built-in server
                                cannot start. Reinstall <strong>Node.js LTS</strong> (from
                                nodejs.org), or go back and choose{' '}
                                <strong>External server URL</strong> with Docker.
                              </>
                            ) : (
                              <>
                                Install <strong>Node.js 22+ LTS</strong> (from nodejs.org) to run
                                the built-in server, or go back and choose{' '}
                                <strong>External server URL</strong> with Docker.
                              </>
                            )}
                          </div>
                        )}

                        {busyPot && potProgress ? (
                          <div className={common.column} style={{ gap: '6px' }}>
                            <div className={common.row}>
                              <Spinner size="tiny" />
                              <Caption1>
                                {potProgress.message ??
                                  `${POT_PHASE_TEXT[potProgress.phase]}…`}
                              </Caption1>
                            </div>
                            <ProgressBar />
                          </div>
                        ) : (
                          <div className={common.row} style={{ flexWrap: 'wrap' }}>
                            {(!pot?.serverInstalled || !pot.pluginInstalled) && (
                              <Button
                                appearance="primary"
                                size="small"
                                icon={<CloudArrowDown20Regular />}
                                disabled={!diagnostics?.node?.supported || !diagnostics?.npmAvailable}
                                onClick={() => void installServer()}
                              >
                                Install server &amp; plugin
                              </Button>
                            )}
                            {pot?.serverInstalled && !pot.managedRunning && (
                              <Button
                                appearance="primary"
                                size="small"
                                icon={
                                  startingPot ? <Spinner size="tiny" /> : <Play20Regular />
                                }
                                disabled={startingPot}
                                onClick={() => void startManagedServer()}
                              >
                                {startingPot ? 'Starting…' : 'Start server'}
                              </Button>
                            )}
                            {pot?.managedRunning && (
                              <Button
                                appearance="secondary"
                                size="small"
                                icon={<Stop20Regular />}
                                onClick={() => void stopManagedServer()}
                              >
                                Stop server
                              </Button>
                            )}
                          </div>
                        )}
                        {pot?.lastError && !busyPot && (
                          <Caption1 className={styles.problem}>{pot.lastError}</Caption1>
                        )}
                      </div>
                    )}

                    {draft.youtubePoToken.mode === 'external' && (
                      <div className={styles.subPanel}>
                        <Field label="Server URL" hint="Default bgutil address is http://127.0.0.1:4416">
                          <div className={common.row}>
                            <Input
                              className={common.grow}
                              aria-label="PO Token server URL"
                              value={draft.youtubePoToken.externalUrl}
                              onChange={(_, data) =>
                                setDraft((cur) => ({
                                  ...cur,
                                  youtubePoToken: {
                                    ...cur.youtubePoToken,
                                    externalUrl: data.value,
                                  },
                                }))
                              }
                            />
                            <Button
                              appearance="primary"
                              size="small"
                              icon={pinging ? <Spinner size="tiny" /> : <GlobePerson20Regular />}
                              disabled={pinging}
                              onClick={() => void testExternalPing()}
                            >
                              Test
                            </Button>
                          </div>
                        </Field>

                        {pingResult && (
                          <div className={common.row}>
                            {pingResult.reachable ? (
                              <CheckmarkCircle16Filled className={styles.ok} />
                            ) : (
                              <ErrorCircle16Filled className={styles.problem} />
                            )}
                            <Caption1 className={pingResult.reachable ? undefined : styles.problem}>
                              {pingResult.reachable
                                ? `Connected · bgutil ${pingResult.version ?? 'ready'}${pingResult.uptimeSec !== null ? ` (up ${pingResult.uptimeSec}s)` : ''}`
                                : pingResult.error ?? 'Could not connect.'}
                            </Caption1>
                          </div>
                        )}

                        <div className={common.row} style={{ justifyContent: 'space-between' }}>
                          <Caption1 className={common.muted}>
                            yt-dlp plugin:{' '}
                            {pot?.pluginInstalled
                              ? `Installed (v${pot.pinnedVersion})`
                              : 'Not installed in Ritsu yet'}
                          </Caption1>
                          {!pot?.pluginInstalled && (
                            <Button
                              appearance="secondary"
                              size="small"
                              icon={<CloudArrowDown20Regular />}
                              disabled={busyPot}
                              onClick={() => void installPlugin()}
                            >
                              Install plugin
                            </Button>
                          )}
                        </div>

                        <Caption1 className={common.muted}>
                          Running Docker? Start bgutil with:
                        </Caption1>
                        <div className={styles.codeBox}>
                          <code className={mergeClasses(common.monospace, common.grow)}>
                            {DOCKER_CMD}
                          </code>
                          <Button
                            appearance="subtle"
                            size="small"
                            icon={<Copy16Regular />}
                            aria-label="Copy Docker command"
                            onClick={() => void copyDocker()}
                          />
                        </div>
                      </div>
                    )}
                  </>
                )}

                {step === 4 && (
                  <>
                    <Body2>
                      <strong>Test your YouTube setup</strong>
                    </Body2>
                    <Caption1 className={common.muted}>
                      Run a lightweight check (no audio is downloaded) to confirm your PO Token
                      server, cookies, and yt-dlp work together cleanly.
                    </Caption1>

                    <Field
                      label="YouTube video URL to test (optional)"
                      hint="Leave blank to test against a standard public YouTube video."
                    >
                      <div className={common.row}>
                        <Input
                          className={common.grow}
                          aria-label="Test YouTube URL"
                          placeholder="https://www.youtube.com/watch?v=…"
                          value={testUrl}
                          onChange={(_, data) => setTestUrl(data.value)}
                        />
                        <Button
                          appearance="primary"
                          icon={testing ? <Spinner size="tiny" /> : <CheckmarkCircle20Regular />}
                          disabled={testing}
                          onClick={() => void runVerification()}
                        >
                          {testing ? 'Testing…' : 'Test setup'}
                        </Button>
                      </div>
                    </Field>

                    {testResult && (
                      <div className={styles.checksList}>
                        {testResult.checks.map((item) => (
                          <div key={item.id} className={styles.checkRow}>
                            {item.ok ? (
                              <CheckmarkCircle16Filled className={styles.ok} />
                            ) : (
                              <ErrorCircle16Filled className={styles.problem} />
                            )}
                            <div className={common.column} style={{ gap: '2px' }}>
                              <Body2>
                                <strong>{item.label}</strong>
                              </Body2>
                              <Caption1 className={item.ok ? common.muted : styles.problem}>
                                {item.detail}
                              </Caption1>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className={styles.subPanel}>
                      <Body2>
                        <strong>Ready to save</strong>
                      </Body2>
                      <Caption1 className={common.muted}>
                        Slow mode: <strong>{draft.youtubeSlowMode ? 'On' : 'Off'}</strong> ·
                        Cookies: <strong>{draft.youtubeCookies.mode}</strong> · PO Token:{' '}
                        <strong>{draft.youtubePoToken.mode}</strong>
                      </Caption1>
                    </div>
                  </>
                )}
              </div>
            </div>
          </DialogContent>
          <DialogActions>
            <div className={styles.footerBar}>
              <div className={common.row}>
                {step > 0 && (
                  <Button
                    appearance="secondary"
                    disabled={saving}
                    onClick={() => setStep((s) => Math.max(0, s - 1))}
                  >
                    Back
                  </Button>
                )}
              </div>
              <div className={common.row}>
                <Button appearance="secondary" disabled={saving || testing} onClick={close}>
                  Cancel
                </Button>
                {step < STEPS.length - 1 ? (
                  <Button appearance="primary" onClick={() => setStep((s) => s + 1)}>
                    Next
                  </Button>
                ) : (
                  <Button
                    appearance="primary"
                    icon={saving ? <Spinner size="tiny" /> : undefined}
                    disabled={saving || busyPot}
                    onClick={() => void finish()}
                  >
                    Save &amp; finish
                  </Button>
                )}
              </div>
            </div>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

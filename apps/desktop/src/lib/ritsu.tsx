/**
 * Everything the window knows at once: the settings and engine state, the
 * jobs, the theme, and the means to change them. The components below read
 * from here rather than passing it all down as props.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Theme } from '@fluentui/react-components';
import { isActive, type Job } from '@ritsu/protocol';
import { buildTheme, type ColorMode } from '@ritsu/ui-theme';

import { api, messageOf } from './api';
import type {
  EngineProgress,
  PotProgress,
  Settings,
  Snapshot,
  UpdateInfo,
  UpdateProgress,
} from './types';
import { DEFAULT_TEMPLATE } from './layout';
import {
  AUTOMATIC_CHECK_DELAY,
  PROGRESS_EVENT,
  afterLook,
  checksOnItsOwn,
  isBusy,
  mayCheck,
  withProgress,
  type UpdateState,
} from './updateState';
import {
  RELEASES,
  autoWhatsNewReleases,
  manualWhatsNewReleases,
  type WhatsNewRelease,
} from './whatsnew';

export type { UpdateState };

export type View = 'queue' | 'library' | 'settings';

export interface ToastItem {
  id: number;
  text: string;
  intent: 'info' | 'success' | 'error';
}

/** What a fresh install starts with; the same defaults as the Rust side. */
export const DEFAULT_SETTINGS: Settings = {
  libraryDir: null,
  layoutTemplate: DEFAULT_TEMPLATE,
  audioQuality: 'vbr0',
  themeMode: 'system',
  useSystemAccent: true,
  notifications: true,
  chromeExtensionIds: [],
  autoRegisterHost: true,
  saveAlbumArtFile: false,
  checkForUpdates: true,
  youtubeSlowMode: false,
  youtubeCookies: {
    mode: 'off',
    browser: null,
    profile: null,
    container: null,
    filePath: null,
  },
  youtubePoToken: {
    mode: 'off',
    externalUrl: 'http://127.0.0.1:4416',
  },
};

export const VIEW_TITLES: Record<View, string> = {
  queue: 'Queue',
  library: 'Library',
  settings: 'Settings',
};

/** Active jobs first, in queue order; then the newest finished ones. */
function sortJobs(jobs: Job[]): Job[] {
  return [...jobs].sort((a, b) => {
    const aActive = isActive(a.status);
    const bActive = isActive(b.status);
    if (aActive !== bActive) {
      return aActive ? -1 : 1;
    }
    return aActive ? a.id - b.id : (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt);
  });
}

interface RitsuContextValue {
  /** True once the first snapshot has arrived. */
  ready: boolean;
  /** Why the app could not start, when it could not. */
  failure: string | null;
  snapshot: Snapshot | null;
  settings: Settings;
  /** Active jobs first, then the most recent finished ones. */
  jobs: Job[];
  /** Progress of the engine install or update running now, if any. */
  engineProgress: EngineProgress | null;
  /** Progress of a PO Token plugin or server install running now, if any. */
  potProgress: PotProgress | null;
  /** Whether the themed YouTube setup wizard dialog is open. */
  youtubeWizardOpen: boolean;
  /** Whether the What's New modal is open (auto-shown on upgrade, or opened manually). */
  whatsNewOpen: boolean;
  /** Releases currently presented in the What's New modal (cumulative on upgrade, or recent). */
  whatsNewReleases: readonly WhatsNewRelease[];
  /** Version the user upgraded from when What's New opened automatically, else null. */
  whatsNewPreviousVersion: string | null;
  colorMode: ColorMode;
  theme: Theme;
  view: View;
  toasts: ToastItem[];
  update: UpdateState;
  setView: (view: View) => void;
  setYoutubeWizardOpen: (open: boolean) => void;
  openWhatsNew: (manual?: boolean) => void;
  closeWhatsNew: () => void;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  /** Looks for a newer release; resolves with it, or with `null` when there is none or the look failed. */
  checkForUpdate: (automatic?: boolean) => Promise<UpdateInfo | null>;
  /** Downloads the newest release and installs it, which on Windows replaces the running app. */
  installUpdate: () => Promise<void>;
  notify: (text: string, intent?: ToastItem['intent']) => void;
  dismissToast: (id: number) => void;
  /** Shows an error to the user. */
  report: (error: unknown) => void;
}

const RitsuContext = createContext<RitsuContextValue | null>(null);

const appWindow = getCurrentWindow();
const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

export function RitsuProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [engineProgress, setEngineProgress] = useState<EngineProgress | null>(null);
  const [potProgress, setPotProgress] = useState<PotProgress | null>(null);
  const [youtubeWizardOpen, setYoutubeWizardOpen] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [whatsNewReleases, setWhatsNewReleases] = useState<readonly WhatsNewRelease[]>([]);
  const [whatsNewPreviousVersion, setWhatsNewPreviousVersion] = useState<string | null>(null);
  const [systemDark, setSystemDark] = useState(() => darkQuery().matches);
  const [view, setView] = useState<View>('queue');
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [update, setUpdate] = useState<UpdateState>({ status: 'idle' });
  // What the callbacks below see when they run later, outside any render.
  const updateNow = useRef(update);
  updateNow.current = update;
  const toastCounter = useRef(0);
  const settingsCounter = useRef(0);
  const shown = useRef(false);

  const settings = snapshot?.settings ?? DEFAULT_SETTINGS;

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback(
    (text: string, intent: ToastItem['intent'] = 'info') => {
      toastCounter.current += 1;
      const id = toastCounter.current;
      setToasts((current) => [...current.slice(-3), { id, text, intent }]);
      window.setTimeout(
        () => dismissToast(id),
        intent === 'error' ? 9000 : intent === 'success' ? 4500 : 6000,
      );
    },
    [dismissToast],
  );

  const report = useCallback(
    (error: unknown) => {
      console.error(error);
      notify(messageOf(error), 'error');
    },
    [notify],
  );

  const refreshSnapshot = useCallback(async () => {
    try {
      setSnapshot(await api.snapshot());
    } catch (error) {
      report(error);
    }
  }, [report]);

  const checkForUpdate = useCallback(async (automatic = false): Promise<UpdateInfo | null> => {
    // The automatic look fires on a timer, and may find the user halfway
    // through a download; a look must never get in the way of one.
    if (!mayCheck(updateNow.current, automatic)) {
      return null;
    }
    setUpdate({ status: 'checking' });
    try {
      const info = await api.updateCheck();
      setUpdate(afterLook(automatic, { info }));
      return info;
    } catch (error) {
      console.error(error);
      setUpdate(afterLook(automatic, { message: messageOf(error) }));
      return null;
    }
  }, []);

  const installUpdate = useCallback(async () => {
    if (isBusy(updateNow.current)) {
      return;
    }
    setUpdate({ status: 'downloading', received: 0, total: null });
    try {
      // On Windows the app is replaced and started again before this returns.
      await api.updateInstall();
    } catch (error) {
      console.error(error);
      setUpdate({ status: 'failed', message: messageOf(error) });
    }
  }, []);

  const openWhatsNew = useCallback((manual = true) => {
    const app = snapshot?.app;
    const current = app?.version ?? '0.0.0';
    const isDev = app?.dev ?? false;
    setWhatsNewReleases(manualWhatsNewReleases(RELEASES, current, isDev));
    setWhatsNewPreviousVersion(null);
    setWhatsNewOpen(true);
    if (manual) {
      void api.whatsNewMarkSeen().catch(() => {});
    }
  }, [snapshot?.app]);

  const closeWhatsNew = useCallback(() => {
    setWhatsNewOpen(false);
    void api.whatsNewMarkSeen().catch(() => {});
  }, []);

  // Start-up: load everything, subscribe to events, then show the window.
  // The window starts hidden so that it never flashes white or unthemed.
  useEffect(() => {
    let disposed = false;
    let automaticCheck: number | undefined;
    const unlisteners: UnlistenFn[] = [];

    (async () => {
      try {
        const [initial, active, finished, whatsNew] = await Promise.all([
          api.snapshot(),
          api.listJobs('active', 200),
          api.listJobs('finished', 100),
          api.whatsNewStatus().catch(() => null),
        ]);
        if (disposed) {
          return;
        }
        setSnapshot(initial);
        setJobs(sortJobs([...active, ...finished]));
        // Keep the window material in step with a theme choice saved earlier.
        await api.setThemeMode(initial.settings.themeMode);
        // Decide whether to show "What's new" after this launch.
        if (whatsNew) {
          const freshInstall = !initial.settings.libraryDir;
          const missed = autoWhatsNewReleases(RELEASES, {
            currentVersion: whatsNew.currentVersion,
            lastSeenVersion: whatsNew.lastSeenVersion,
            isDev: initial.app.dev,
            freshInstall,
          });
          if (missed.length > 0) {
            setWhatsNewReleases(missed);
            setWhatsNewPreviousVersion(whatsNew.lastSeenVersion);
            setWhatsNewOpen(true);
          } else if (freshInstall && !initial.app.dev) {
            // Brand-new install: record current version silently so future updates show What's New.
            void api.whatsNewMarkSeen().catch(() => {});
          }
        }
        // A quiet look for a newer version, once start-up is out of the way.
        const firstRun = !initial.settings.libraryDir || !initial.engine.ready;
        const onItsOwn = checksOnItsOwn({
          checkForUpdates: initial.settings.checkForUpdates,
          development: initial.app.dev,
          firstRun,
        });
        if (onItsOwn && !disposed) {
          automaticCheck = window.setTimeout(() => {
            void checkForUpdate(true).then((found) => {
              if (found) {
                notify(`Ritsu ${found.version} is available. Install it under Settings.`);
              }
            });
          }, AUTOMATIC_CHECK_DELAY);
        }
      } catch (error) {
        if (!disposed) {
          setFailure(messageOf(error));
        }
      } finally {
        if (!disposed && !shown.current) {
          shown.current = true;
          await appWindow.show();
        }
      }
    })();

    const subscriptions = [
      listen<Job>('jobs://updated', (event) => {
        setJobs((current) =>
          sortJobs([...current.filter((job) => job.id !== event.payload.id), event.payload]),
        );
      }),
      // Jobs were added or removed: the lists no longer know what exists.
      listen('jobs://changed', () => {
        void Promise.all([api.listJobs('active', 200), api.listJobs('finished', 100)])
          .then(([active, finished]) => setJobs(sortJobs([...active, ...finished])))
          .catch(report);
      }),
      listen<EngineProgress>('engine://progress', (event) => {
        setEngineProgress(event.payload);
        const { phase, kind, message } = event.payload;
        if (phase === 'done') {
          notify(`${kind === 'ytdlp' ? 'yt-dlp' : 'ffmpeg'} is installed`, 'success');
        } else if (phase === 'failed') {
          notify(message ?? 'The download failed.', 'error');
        }
        if (phase === 'done' || phase === 'failed') {
          void refreshSnapshot();
        }
      }),
      listen<PotProgress>('pot://progress', (event) => {
        setPotProgress(event.payload);
        const { phase, target, message } = event.payload;
        const label = target === 'server' ? 'PO Token server' : 'PO Token yt-dlp plugin';
        if (phase === 'done') {
          notify(`${label} is installed`, 'success');
        } else if (phase === 'failed') {
          notify(message ?? `Could not install ${label}.`, 'error');
        }
        if (phase === 'done' || phase === 'failed') {
          void refreshSnapshot();
        }
      }),
      listen<Settings>('settings://changed', (event) => {
        setSnapshot((current) => (current ? { ...current, settings: event.payload } : current));
      }),
      listen<UpdateProgress>(PROGRESS_EVENT, (event) => {
        setUpdate((current) => withProgress(current, event.payload));
      }),
    ];
    for (const subscription of subscriptions) {
      subscription.then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlisteners.push(unlisten);
        }
      });
    }

    const onSchemeChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    const query = darkQuery();
    query.addEventListener('change', onSchemeChange);
    // Tauri reports the same thing, including when the theme is overridden.
    const themeSubscription = appWindow.onThemeChanged((event) => {
      setSystemDark(event.payload === 'dark');
    });
    // The accent color is re-read when the window comes back to the front,
    // which is the earliest anyone could have changed it; and so are the
    // files of finished downloads, which a player may have moved meanwhile.
    const focusSubscription = appWindow.onFocusChanged((event) => {
      if (event.payload) {
        void refreshSnapshot();
        void api.reconcileHistory().catch(report);
      }
    });

    return () => {
      disposed = true;
      window.clearTimeout(automaticCheck);
      query.removeEventListener('change', onSchemeChange);
      for (const unlisten of unlisteners) {
        unlisten();
      }
      void themeSubscription.then((unlisten) => unlisten());
      void focusSubscription.then((unlisten) => unlisten());
    };
  }, [refreshSnapshot, report, notify, checkForUpdate]);

  const colorMode: ColorMode =
    settings.themeMode === 'system' ? (systemDark ? 'dark' : 'light') : settings.themeMode;
  const theme = useMemo(
    () => buildTheme(colorMode, settings.useSystemAccent ? (snapshot?.app.accent ?? null) : null),
    [colorMode, settings.useSystemAccent, snapshot?.app.accent],
  );

  useEffect(() => {
    document.documentElement.dataset.mode = colorMode;
    document.documentElement.dataset.backdrop = snapshot?.app.backdrop ?? 'mica';
  }, [colorMode, snapshot?.app.backdrop]);

  const updateSettings = useCallback(
    async (patch: Partial<Settings>) => {
      if (!snapshot) {
        return;
      }
      const previous = snapshot.settings;
      const next = { ...previous, ...patch };
      // Optimistic: the control should respond at once.
      settingsCounter.current += 1;
      const ticket = settingsCounter.current;
      setSnapshot((current) => (current ? { ...current, settings: next } : current));
      try {
        const saved = await api.saveSettings(next);
        if (patch.themeMode !== undefined) {
          await api.setThemeMode(saved.themeMode);
        }
        // A slower save must not overwrite the result of a faster later one.
        if (settingsCounter.current === ticket) {
          setSnapshot((current) => (current ? { ...current, settings: saved } : current));
        }
      } catch (error) {
        setSnapshot((current) => (current ? { ...current, settings: previous } : current));
        throw error;
      }
    },
    [snapshot],
  );

  const value = useMemo<RitsuContextValue>(
    () => ({
      ready: snapshot !== null,
      failure,
      snapshot,
      settings,
      jobs,
      engineProgress,
      potProgress,
      youtubeWizardOpen,
      whatsNewOpen,
      whatsNewReleases,
      whatsNewPreviousVersion,
      colorMode,
      theme,
      view,
      toasts,
      update,
      setView,
      setYoutubeWizardOpen,
      openWhatsNew,
      closeWhatsNew,
      updateSettings,
      refreshSnapshot,
      checkForUpdate,
      installUpdate,
      notify,
      dismissToast,
      report,
    }),
    [
      snapshot,
      failure,
      settings,
      jobs,
      engineProgress,
      potProgress,
      youtubeWizardOpen,
      whatsNewOpen,
      whatsNewReleases,
      whatsNewPreviousVersion,
      colorMode,
      theme,
      view,
      toasts,
      update,
      openWhatsNew,
      closeWhatsNew,
      updateSettings,
      refreshSnapshot,
      checkForUpdate,
      installUpdate,
      notify,
      dismissToast,
      report,
    ],
  );

  return <RitsuContext.Provider value={value}>{children}</RitsuContext.Provider>;
}

/** The app's shared state. Must be used below `RitsuProvider`. */
export function useRitsu(): RitsuContextValue {
  const context = useContext(RitsuContext);
  if (!context) {
    throw new Error('useRitsu must be used inside <RitsuProvider>');
  }
  return context;
}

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
import type { EngineProgress, Settings, Snapshot, UpdateInfo, UpdateProgress } from './types';
import { DEFAULT_TEMPLATE } from './layout';

export type View = 'queue' | 'library' | 'settings';

export interface ToastItem {
  id: number;
  text: string;
  intent: 'info' | 'success' | 'error';
}

/** Where looking for and installing a newer version of Ritsu stands. */
export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'current' }
  | { status: 'available'; info: UpdateInfo }
  | { status: 'downloading'; received: number; total: number | null }
  | { status: 'installing' }
  /** Only a check the user asked for reports that it failed. */
  | { status: 'failed'; message: string };

/** How long after start-up the automatic look for a newer version begins. */
const AUTOMATIC_CHECK_DELAY = 4000;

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
  colorMode: ColorMode;
  theme: Theme;
  view: View;
  toasts: ToastItem[];
  update: UpdateState;
  setView: (view: View) => void;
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
  const [systemDark, setSystemDark] = useState(() => darkQuery().matches);
  const [view, setView] = useState<View>('queue');
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [update, setUpdate] = useState<UpdateState>({ status: 'idle' });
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
    setUpdate({ status: 'checking' });
    try {
      const info = await api.updateCheck();
      setUpdate(info ? { status: 'available', info } : { status: 'current' });
      return info;
    } catch (error) {
      console.error(error);
      // An automatic look that cannot reach the manifest is not news.
      setUpdate(automatic ? { status: 'idle' } : { status: 'failed', message: messageOf(error) });
      return null;
    }
  }, []);

  const installUpdate = useCallback(async () => {
    setUpdate({ status: 'downloading', received: 0, total: null });
    try {
      // On Windows the app is replaced and started again before this returns.
      await api.updateInstall();
    } catch (error) {
      console.error(error);
      setUpdate({ status: 'failed', message: messageOf(error) });
    }
  }, []);

  // Start-up: load everything, subscribe to events, then show the window.
  // The window starts hidden so that it never flashes white or unthemed.
  useEffect(() => {
    let disposed = false;
    let automaticCheck: number | undefined;
    const unlisteners: UnlistenFn[] = [];

    (async () => {
      try {
        const [initial, active, finished] = await Promise.all([
          api.snapshot(),
          api.listJobs('active', 200),
          api.listJobs('finished', 100),
        ]);
        if (disposed) {
          return;
        }
        setSnapshot(initial);
        setJobs(sortJobs([...active, ...finished]));
        // Keep the window material in step with a theme choice saved earlier.
        await api.setThemeMode(initial.settings.themeMode);
        // A quiet look for a newer version, once start-up is out of the way.
        // It is not for a development build, which must not be replaced by a
        // release, nor for a first run that is still being set up.
        const settlingIn = !initial.settings.libraryDir || !initial.engine.ready;
        if (initial.settings.checkForUpdates && !initial.app.dev && !settlingIn && !disposed) {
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
      listen<Settings>('settings://changed', (event) => {
        setSnapshot((current) => (current ? { ...current, settings: event.payload } : current));
      }),
      listen<UpdateProgress>('update://progress', (event) => {
        const { received, total } = event.payload;
        setUpdate((current) => {
          if (current.status !== 'downloading' && current.status !== 'installing') {
            return current;
          }
          // The event for a complete download always carries the size.
          return total !== null && received >= total
            ? { status: 'installing' }
            : { status: 'downloading', received, total };
        });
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
    // which is the earliest anyone could have changed it.
    const focusSubscription = appWindow.onFocusChanged((event) => {
      if (event.payload) {
        void refreshSnapshot();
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
      colorMode,
      theme,
      view,
      toasts,
      update,
      setView,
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
      colorMode,
      theme,
      view,
      toasts,
      update,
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

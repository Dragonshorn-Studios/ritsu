import { useEffect } from 'react';
import {
  Spinner,
  Title2,
  Body1,
  makeStyles,
  tokens,
} from '@fluentui/react-components';

import { ToastHost } from './components/ToastHost';
import { WhatsNewDialog } from './components/WhatsNewDialog';
import { YouTubeWizard } from './components/YouTubeWizard';
import { useCommonStyles } from './components/styles';
import { RitsuProvider, useRitsu } from './lib/ritsu';
import { Nav } from './shell/Nav';
import { TitleBar } from './shell/TitleBar';
import { AppProvider } from './theme/AppProvider';
import { QueueView } from './views/QueueView';
import { LibraryView } from './views/LibraryView';
import { SettingsView } from './views/SettingsView';
import { SetupDialog } from './views/SetupDialog';

const useStyles = makeStyles({
  app: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    color: tokens.colorNeutralForeground1,
  },
  body: { display: 'flex', flex: '1', minHeight: '0' },
  view: { display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0', minHeight: '0' },
});

function Shell() {
  const styles = useStyles();
  const common = useCommonStyles();
  const {
    ready,
    failure,
    theme,
    view,
    settings,
    snapshot,
    youtubeWizardOpen,
    setYoutubeWizardOpen,
    whatsNewOpen,
    whatsNewReleases,
    whatsNewPreviousVersion,
    closeWhatsNew,
  } = useRitsu();

  // A file or a link let go anywhere but on a row that takes it must come to
  // nothing: left to the browser, a file is opened in place of the app. A row
  // cancels the event for itself and keeps its own cursor.
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (!event.defaultPrevented && event.dataTransfer) {
        event.dataTransfer.dropEffect = 'none';
        event.preventDefault();
      }
    };
    const onDrop = (event: DragEvent) => event.preventDefault();
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  // Until the first snapshot arrives nothing can be shown; the window is
  // still hidden at this point anyway.
  if (failure) {
    return (
      <AppProvider theme={theme}>
        <div className={common.empty}>
          <Title2>Ritsu could not start</Title2>
          <Body1>{failure}</Body1>
        </div>
      </AppProvider>
    );
  }
  if (!ready || !snapshot) {
    return (
      <AppProvider theme={theme}>
        <div className={common.empty}>
          <Spinner size="medium" label="Starting Ritsu" />
        </div>
      </AppProvider>
    );
  }

  const needsSetup = !settings.libraryDir || !snapshot.engine.ready;

  return (
    <AppProvider theme={theme}>
      <div className={styles.app}>
        <TitleBar />
        <div className={styles.body}>
          <Nav />
          <main className={styles.view}>
            {view === 'queue' && <QueueView />}
            {view === 'library' && <LibraryView />}
            {view === 'settings' && <SettingsView />}
          </main>
        </div>
        <ToastHost />
        <YouTubeWizard open={youtubeWizardOpen} onClose={() => setYoutubeWizardOpen(false)} />
        <WhatsNewDialog
          open={whatsNewOpen && !needsSetup}
          releases={whatsNewReleases}
          previousVersion={whatsNewPreviousVersion}
          onClose={closeWhatsNew}
        />
        {needsSetup && <SetupDialog />}
      </div>
    </AppProvider>
  );
}

export function App() {
  return (
    <RitsuProvider>
      <Shell />
    </RitsuProvider>
  );
}

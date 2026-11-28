import {
  FluentProvider,
  Spinner,
  Title2,
  Body1,
  makeStyles,
  tokens,
} from '@fluentui/react-components';

import { ToastHost } from './components/ToastHost';
import { useCommonStyles } from './components/styles';
import { RitsuProvider, useRitsu } from './lib/ritsu';
import { Nav } from './shell/Nav';
import { TitleBar } from './shell/TitleBar';
import { QueueView } from './views/QueueView';
import { LibraryView } from './views/LibraryView';
import { SettingsView } from './views/SettingsView';
import { SetupDialog } from './views/SetupDialog';

const useStyles = makeStyles({
  // Transparent, so that the Windows material behind the window shows.
  provider: { height: '100%', backgroundColor: 'transparent' },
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
  const { ready, failure, theme, view, settings, snapshot } = useRitsu();

  // Until the first snapshot arrives nothing can be shown; the window is
  // still hidden at this point anyway.
  if (failure) {
    return (
      <FluentProvider theme={theme} className={styles.provider}>
        <div className={common.empty}>
          <Title2>Ritsu could not start</Title2>
          <Body1>{failure}</Body1>
        </div>
      </FluentProvider>
    );
  }
  if (!ready || !snapshot) {
    return (
      <FluentProvider theme={theme} className={styles.provider}>
        <div className={common.empty}>
          <Spinner size="medium" label="Starting Ritsu" />
        </div>
      </FluentProvider>
    );
  }

  const needsSetup = !settings.libraryDir || !snapshot.engine.ready;

  return (
    <FluentProvider theme={theme} className={styles.provider}>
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
        {needsSetup && <SetupDialog />}
      </div>
    </FluentProvider>
  );
}

export function App() {
  return (
    <RitsuProvider>
      <Shell />
    </RitsuProvider>
  );
}

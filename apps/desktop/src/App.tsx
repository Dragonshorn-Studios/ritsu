import type { CSSProperties } from 'react';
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
  app: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    color: tokens.colorNeutralForeground1,
  },
  body: { display: 'flex', flex: '1', minHeight: '0' },
  view: { display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0', minHeight: '0' },
});

/**
 * Fills the window and stays transparent, so that the Windows material
 * behind it shows. It goes on as `style`, not as a class: Fluent copies the
 * provider's class onto every portal it opens, and one with `height: 100%`
 * made each tooltip's container a sheet over the whole window that stole
 * the hover from the icon under the cursor.
 */
const PROVIDER_STYLE: CSSProperties = { height: '100%', backgroundColor: 'transparent' };

function Shell() {
  const styles = useStyles();
  const common = useCommonStyles();
  const { ready, failure, theme, view, settings, snapshot } = useRitsu();

  // Until the first snapshot arrives nothing can be shown; the window is
  // still hidden at this point anyway.
  if (failure) {
    return (
      <FluentProvider theme={theme} style={PROVIDER_STYLE}>
        <div className={common.empty}>
          <Title2>Ritsu could not start</Title2>
          <Body1>{failure}</Body1>
        </div>
      </FluentProvider>
    );
  }
  if (!ready || !snapshot) {
    return (
      <FluentProvider theme={theme} style={PROVIDER_STYLE}>
        <div className={common.empty}>
          <Spinner size="medium" label="Starting Ritsu" />
        </div>
      </FluentProvider>
    );
  }

  const needsSetup = !settings.libraryDir || !snapshot.engine.ready;

  return (
    <FluentProvider theme={theme} style={PROVIDER_STYLE}>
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

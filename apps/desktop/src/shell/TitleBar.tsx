import { useEffect, useState } from 'react';
import { makeStyles, mergeClasses, shorthands } from '@fluentui/react-components';
import {
  Dismiss16Regular,
  LineHorizontal1Regular,
  MaximizeRegular,
  SquareHintAppsRegular,
} from '@fluentui/react-icons';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { VIEW_TITLES, useRitsu } from '../lib/ritsu';
import logo from '../../src-tauri/icons/32x32.png';

const appWindow = getCurrentWindow();

const useStyles = makeStyles({
  bar: {
    display: 'flex',
    alignItems: 'stretch',
    flexShrink: 0,
    height: '40px',
    userSelect: 'none',
  },
  // A maximized frame-less window reaches past the edge of the screen, so
  // the controls need to stay clear of the top.
  barMaximized: { ...shorthands.padding('8px', '0', '0', '0') },
  drag: {
    display: 'flex',
    alignItems: 'center',
    flex: '1',
    gap: '10px',
    minWidth: '0',
    ...shorthands.padding('0', '0', '0', '14px'),
  },
  logo: { width: '16px', height: '16px' },
  title: { fontSize: '12px', fontWeight: 600 },
  crumb: {
    fontSize: '12px',
    color: 'var(--text-secondary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  captions: { display: 'flex', alignSelf: 'flex-start' },
  // Windows' own caption buttons: 46 by 32, no border, no rounded corners.
  caption: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '46px',
    height: '32px',
    ...shorthands.border('0', 'none', 'transparent'),
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'default',
    ':hover': { backgroundColor: 'var(--caption-hover)' },
    ':active': { backgroundColor: 'rgba(128, 128, 128, 0.3)' },
  },
  close: {
    ':hover': { backgroundColor: '#c42b1c', color: '#ffffff' },
    ':active': { backgroundColor: '#b3271a', color: '#ffffff' },
  },
});

/**
 * The window has no frame of its own (that is what lets the Windows material
 * cover the whole window, caption area included), so it draws its title bar
 * here. `"deep"` makes everything in the bar draggable, including the icon
 * and the text, while real buttons stay clickable. Dragging moves the window
 * and a double-click maximizes it, as with a regular title bar.
 */
export function TitleBar() {
  const styles = useStyles();
  const { view } = useRitsu();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let disposed = false;
    const update = async () => {
      const value = await appWindow.isMaximized();
      if (!disposed) {
        setMaximized(value);
      }
    };
    void update();
    const subscription = appWindow.onResized(() => void update());
    return () => {
      disposed = true;
      void subscription.then((unlisten) => unlisten());
    };
  }, []);

  return (
    <header
      data-tauri-drag-region="deep"
      className={mergeClasses(styles.bar, maximized && styles.barMaximized)}
    >
      <div className={styles.drag}>
        <img src={logo} alt="" className={styles.logo} draggable={false} />
        <span className={styles.title}>Ritsu</span>
        <span className={styles.crumb}>{VIEW_TITLES[view]}</span>
      </div>
      <div className={styles.captions}>
        <button
          type="button"
          className={styles.caption}
          aria-label="Minimize"
          title="Minimize"
          onClick={() => void appWindow.minimize()}
        >
          <LineHorizontal1Regular fontSize="10px" />
        </button>
        <button
          type="button"
          className={styles.caption}
          aria-label={maximized ? 'Restore' : 'Maximize'}
          title={maximized ? 'Restore' : 'Maximize'}
          onClick={() => void appWindow.toggleMaximize()}
        >
          {maximized ? (
            <SquareHintAppsRegular fontSize="10px" />
          ) : (
            <MaximizeRegular fontSize="10px" />
          )}
        </button>
        <button
          type="button"
          className={mergeClasses(styles.caption, styles.close)}
          aria-label="Close"
          title="Close"
          onClick={() => void appWindow.close()}
        >
          <Dismiss16Regular fontSize="10px" />
        </button>
      </div>
    </header>
  );
}

import type { FluentIcon } from '@fluentui/react-icons';
import {
  ArrowDownload20Regular,
  MusicNote220Regular,
  Settings20Regular,
} from '@fluentui/react-icons';
import { makeStyles, mergeClasses, shorthands, tokens } from '@fluentui/react-components';

import { isActive } from '@ritsu/protocol';
import { useRitsu, type View } from '../lib/ritsu';

const ITEMS: ReadonlyArray<{ id: View; label: string; icon: FluentIcon }> = [
  { id: 'queue', label: 'Queue', icon: ArrowDownload20Regular },
  { id: 'library', label: 'Library', icon: MusicNote220Regular },
  { id: 'settings', label: 'Settings', icon: Settings20Regular },
];

const useStyles = makeStyles({
  nav: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: '196px',
    ...shorthands.padding('4px', '8px', '8px'),
  },
  item: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    height: '36px',
    flexShrink: 0,
    ...shorthands.border('0', 'none', 'transparent'),
    borderRadius: '4px',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'default',
    fontSize: '14px',
    textAlign: 'left',
    ':hover': { backgroundColor: 'var(--layer)' },
    // Windows 11 marks the open page with a short bar at the left edge.
    '&[aria-current="page"]::before': {
      content: '""',
      position: 'absolute',
      left: 0,
      top: '10px',
      width: '3px',
      height: '16px',
      borderRadius: '2px',
      backgroundColor: tokens.colorBrandForeground1,
    },
  },
  itemActive: { backgroundColor: 'var(--card)' },
  icon: { ...shorthands.margin('0', '0', '0', '10px'), flexShrink: 0 },
  label: { flex: '1' },
  count: {
    ...shorthands.margin('0', '10px', '0', '0'),
    fontSize: '12px',
    color: 'var(--text-secondary)',
  },
  // Windows 11 marks a page that has something to say with a small dot.
  updateDot: {
    ...shorthands.margin('0', '10px', '0', '0'),
    width: '8px',
    height: '8px',
    borderRadius: '4px',
    flexShrink: 0,
    backgroundColor: tokens.colorBrandForeground1,
  },
});

/** The left-hand navigation, in the manner of Windows 11's settings pages. */
export function Nav() {
  const styles = useStyles();
  const { view, setView, jobs, update } = useRitsu();
  const running = jobs.filter((job) => isActive(job.status)).length;

  return (
    <nav className={styles.nav} aria-label="Main">
      {ITEMS.map((item) => {
        const Icon = item.icon;
        const current = view === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className={mergeClasses(styles.item, current && styles.itemActive)}
            aria-current={current ? 'page' : undefined}
            onClick={() => setView(item.id)}
          >
            <Icon className={styles.icon} />
            <span className={styles.label}>{item.label}</span>
            {item.id === 'queue' && running > 0 && (
              <span className={styles.count}>{running}</span>
            )}
            {item.id === 'settings' && update.status === 'available' && (
              <span className={styles.updateDot} role="img" aria-label="A newer version is available" />
            )}
          </button>
        );
      })}
    </nav>
  );
}

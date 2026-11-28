/** Styles shared by the views: WinUI's layering over the window material. */
import { makeStyles, shorthands } from '@fluentui/react-components';

export const useCommonStyles = makeStyles({
  page: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0' },
  pageHeader: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: '12px',
    paddingTop: '20px',
    paddingRight: '24px',
    paddingBottom: '12px',
    paddingLeft: '24px',
  },
  pageSpacing: { flex: '1' },
  scroll: {
    flex: '1',
    minHeight: '0',
    overflowY: 'auto',
    paddingTop: '0px',
    paddingRight: '24px',
    paddingBottom: '24px',
    paddingLeft: '24px',
  },
  sectionTitle: {
    fontSize: '14px',
    fontWeight: 600,
    lineHeight: '20px',
    marginTop: '20px',
    marginBottom: '8px',
  },
  // A surface that sits one level above the window material.
  card: {
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
    ...shorthands.borderRadius('8px'),
    ...shorthands.padding('16px'),
    backgroundColor: 'var(--card)',
  },
  row: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' },
  column: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: '0' },
  grow: { flex: '1', minWidth: '0' },
  muted: { color: 'var(--text-secondary)', fontSize: '12px' },
  monospace: {
    fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
    fontSize: '12px',
    overflowWrap: 'anywhere',
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    flex: '1',
    gap: '8px',
    ...shorthands.padding('48px', '24px'),
    color: 'var(--text-secondary)',
    textAlign: 'center',
  },
  // A list row: anything directly inside lines up in one line.
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    minWidth: '0',
    minHeight: '56px',
    ...shorthands.borderBottom('1px', 'solid', 'var(--stroke)'),
    ...shorthands.padding('8px', '8px'),
  },
});

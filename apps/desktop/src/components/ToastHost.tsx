import {
  Button,
  Toast,
  ToastTitle,
  makeStyles,
} from '@fluentui/react-components';
import {
  CheckmarkCircle16Filled,
  Dismiss16Regular,
  DismissCircle16Filled,
  Info16Filled,
} from '@fluentui/react-icons';

import { useRitsu, type ToastItem } from '../lib/ritsu';

const INTENT_ICON = {
  info: Info16Filled,
  success: CheckmarkCircle16Filled,
  error: DismissCircle16Filled,
} as const;

const useStyles = makeStyles({
  host: {
    position: 'fixed',
    right: '16px',
    bottom: '16px',
    zIndex: 1000,
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    maxWidth: '420px',
  },
  toast: {
    // Fluent draws toasts for an opaque page; Ritsu's sit on a translucent
    // window, so they get the solid surface of a flyout instead.
    backgroundColor: 'var(--flyout)',
    boxShadow: '0 8px 16px rgba(0, 0, 0, 0.14), 0 0 2px rgba(0, 0, 0, 0.12)',
  },
  title: { alignItems: 'flex-start', gap: '8px' },
  text: { flex: '1', overflowWrap: 'anywhere' },
  success: { color: '#6bbe45' },
  error: { color: '#e81123' },
});

/** Transient messages in the corner of the window. */
export function ToastHost() {
  const styles = useStyles();
  const { toasts, dismissToast } = useRitsu();

  return (
    <div className={styles.host} role="status" aria-live="polite">
      {toasts.map((toast: ToastItem) => {
        const Icon = INTENT_ICON[toast.intent];
        return (
          <Toast key={toast.id} className={styles.toast}>
            <ToastTitle
              className={styles.title}
              action={
                <Button
                  appearance="transparent"
                  size="small"
                  icon={<Dismiss16Regular />}
                  aria-label="Dismiss"
                  onClick={() => dismissToast(toast.id)}
                />
              }
            >
              {toast.intent === 'info' ? <Icon /> : <Icon className={styles[toast.intent]} />}
              <span className={styles.text}>{toast.text}</span>
            </ToastTitle>
          </Toast>
        );
      })}
    </div>
  );
}

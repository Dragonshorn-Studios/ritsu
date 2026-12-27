import {
  CheckmarkCircle16Regular,
  Sparkle20Filled,
  Wrench16Regular,
  Bug16Regular,
} from '@fluentui/react-icons';
import {
  Badge,
  Body1,
  Body2,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';

import { useCommonStyles } from './styles';
import type { ReleaseNoteKind, WhatsNewRelease } from '../lib/whatsnew';

const useStyles = makeStyles({
  surface: {
    maxWidth: '560px',
    width: '100%',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
  },
  iconBadge: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    flexShrink: 0,
    ...shorthands.borderRadius('10px'),
    backgroundColor: tokens.colorBrandBackground2,
    color: tokens.colorBrandForeground1,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    maxHeight: '420px',
    overflowY: 'auto',
    paddingRight: '4px',
  },
  releaseCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    ...shorthands.padding('14px'),
    ...shorthands.borderRadius('8px'),
    backgroundColor: 'var(--layer)',
    ...shorthands.border('1px', 'solid', 'var(--stroke)'),
  },
  releaseHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  version: {
    fontWeight: 600,
    fontSize: '15px',
  },
  summary: {
    color: 'var(--text-secondary)',
  },
  items: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    margin: 0,
    padding: 0,
    listStyleType: 'none',
  },
  item: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
  },
  itemIcon: {
    flexShrink: 0,
    marginTop: '2px',
    color: tokens.colorBrandForeground1,
  },
  itemText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  itemTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  },
  itemTitle: {
    fontWeight: 600,
  },
});

const KIND_LABEL: Record<ReleaseNoteKind, string> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
};

const KIND_COLOR: Record<ReleaseNoteKind, 'brand' | 'informative' | 'success'> = {
  new: 'brand',
  improved: 'informative',
  fixed: 'success',
};

function KindIcon({ kind }: { kind: ReleaseNoteKind }) {
  switch (kind) {
    case 'new':
      return <CheckmarkCircle16Regular />;
    case 'improved':
      return <Wrench16Regular />;
    case 'fixed':
      return <Bug16Regular />;
  }
}

export interface WhatsNewDialogProps {
  open: boolean;
  releases: readonly WhatsNewRelease[];
  /** The version the user upgraded from, when shown automatically after an update. */
  previousVersion?: string | null;
  onClose: () => void;
}

/**
 * Shown automatically on first launch after updating to a newer version
 * (summarising every version missed since the previous launch), and reopenable
 * anytime from Settings → About.
 */
export function WhatsNewDialog({
  open,
  releases,
  previousVersion = null,
  onClose,
}: WhatsNewDialogProps) {
  const styles = useStyles();
  const common = useCommonStyles();

  if (!open || releases.length === 0) {
    return null;
  }

  const first = releases[0];
  const last = releases[releases.length - 1];
  if (!first || !last) {
    return null;
  }

  const heading = previousVersion
    ? `What's new since Ritsu ${previousVersion}`
    : releases.length === 1
      ? `What's new in Ritsu ${first.version}`
      : "What's new in Ritsu";

  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        if (!data.open) {
          onClose();
        }
      }}
    >
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>
            <div className={styles.header}>
              <span className={styles.iconBadge} aria-hidden="true">
                <Sparkle20Filled />
              </span>
              <span>{heading}</span>
            </div>
          </DialogTitle>
          <DialogContent className={styles.list}>
            {releases.map((release, index) => (
              <section key={release.version} className={styles.releaseCard}>
                <div className={styles.releaseHead}>
                  <Body2 className={styles.version}>Ritsu {release.version}</Body2>
                  {index === 0 && (
                    <Badge appearance="tint" color="brand" size="small">
                      Latest
                    </Badge>
                  )}
                  {release.date && <Caption1 className={common.muted}>{release.date}</Caption1>}
                </div>
                {release.summary && (
                  <Body1 className={styles.summary}>{release.summary}</Body1>
                )}
                <ul className={styles.items}>
                  {release.items.map((item) => (
                    <li key={item.title} className={styles.item}>
                      <span className={styles.itemIcon} aria-hidden="true">
                        <KindIcon kind={item.kind} />
                      </span>
                      <div className={styles.itemText}>
                        <div className={styles.itemTitleRow}>
                          <Badge
                            appearance="tint"
                            color={KIND_COLOR[item.kind]}
                            size="small"
                          >
                            {KIND_LABEL[item.kind]}
                          </Badge>
                          <Body2 className={styles.itemTitle}>{item.title}</Body2>
                        </div>
                        {item.detail && (
                          <Caption1 className={common.muted}>{item.detail}</Caption1>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="primary">Got it</Button>
            </DialogTrigger>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

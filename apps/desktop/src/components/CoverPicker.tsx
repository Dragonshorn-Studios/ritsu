import { useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import {
  ClipboardPaste20Regular,
  Delete20Regular,
  Image20Regular,
  Link20Regular,
} from '@fluentui/react-icons';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  makeStyles,
} from '@fluentui/react-components';

import type { CoverSource } from '../lib/types';

const useStyles = makeStyles({
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px' },
  content: { width: '360px', maxWidth: '80vw' },
});

function looksLikeHttp(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

interface CoverPickerProps {
  /** Whether there is a cover that could be taken away. */
  hasCover: boolean;
  busy: boolean;
  onPick: (source: CoverSource) => void;
}

/**
 * The ways of getting a cover: an image file, whatever is on the clipboard
 * (a screenshot works), or a link to an image on the web.
 */
export function CoverPicker({ hasCover, busy, onPick }: CoverPickerProps) {
  const styles = useStyles();
  const [choosing, setChoosing] = useState(false);
  const [linking, setLinking] = useState(false);
  const [link, setLink] = useState('');
  const disabled = busy || choosing;

  const chooseFile = async () => {
    setChoosing(true);
    try {
      const picked = await open({
        multiple: false,
        title: 'Choose a cover image',
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
      });
      // `null` when the dialog is dismissed.
      if (typeof picked === 'string') {
        onPick({ kind: 'file', path: picked });
      }
    } finally {
      setChoosing(false);
    }
  };

  const useLink = () => {
    setLinking(false);
    const url = link.trim();
    setLink('');
    onPick({ kind: 'url', url });
  };

  return (
    <>
      <div className={styles.row} role="group" aria-label="Cover">
        <Button size="small" disabled={disabled} icon={<Image20Regular />} onClick={() => void chooseFile()}>
          Image…
        </Button>
        <Button
          size="small"
          disabled={disabled}
          icon={<ClipboardPaste20Regular />}
          onClick={() => onPick({ kind: 'clipboard' })}
        >
          Paste
        </Button>
        <Button size="small" disabled={disabled} icon={<Link20Regular />} onClick={() => setLinking(true)}>
          Link…
        </Button>
        {hasCover && (
          <Button
            size="small"
            disabled={disabled}
            icon={<Delete20Regular />}
            onClick={() => onPick({ kind: 'remove' })}
          >
            Remove
          </Button>
        )}
      </div>

      <Dialog open={linking} onOpenChange={(_, data) => !data.open && setLinking(false)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Cover from a link</DialogTitle>
            <DialogContent className={styles.content}>
              <Field
                label="Image address"
                hint="Right-click an image on the web and choose “Copy image address”."
              >
                <Input
                  aria-label="Image address"
                  placeholder="https://…"
                  value={link}
                  autoFocus
                  onChange={(_, data) => setLink(data.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && looksLikeHttp(link)) {
                      useLink();
                    }
                  }}
                />
              </Field>
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Cancel</Button>
              </DialogTrigger>
              <Button appearance="primary" disabled={!looksLikeHttp(link)} onClick={useLink}>
                Use it
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}

import { useEffect, useState } from 'react';
import type { TrackMeta } from '@ritsu/protocol';
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Spinner,
} from '@fluentui/react-components';

import { api } from '../lib/api';
import { renderLayout } from '../lib/layout';
import { useRitsu } from '../lib/ritsu';
import { useCommonStyles } from '../components/styles';
import { isTrackMetaValid, TrackForm } from '../components/TrackForm';
import type { CoverMark, TrackView } from '../lib/types';

const EMPTY: TrackMeta = {
  title: '',
  artist: '',
  album: '',
  albumArtist: '',
  trackNumber: null,
  year: null,
  genre: '',
};

const NOT_A_COVER: CoverMark = { isCover: false, originalArtist: '' };

interface TagsDialogProps {
  track: TrackView | null;
  onClose: () => void;
  /** Called after the file's tags were rewritten. */
  onSaved: () => void;
}

/** Changes the tags of a file that is already in the library. */
export function TagsDialog({ track, onClose, onSaved }: TagsDialogProps) {
  const common = useCommonStyles();
  const { settings, notify, report } = useRitsu();
  const [meta, setMeta] = useState<TrackMeta>(EMPTY);
  const [cover, setCover] = useState<CoverMark>(NOT_A_COVER);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (track) {
      setMeta(track.meta);
      setCover({ isCover: track.isCover, originalArtist: track.originalArtist });
    }
  }, [track]);

  const target = track ? renderLayout(settings.layoutTemplate, meta) : '';

  const save = async () => {
    if (!track) {
      return;
    }
    setBusy(true);
    try {
      // Unticked, there is no one for it to be originally by.
      const mark = cover.isCover
        ? { isCover: true, originalArtist: cover.originalArtist.trim() }
        : NOT_A_COVER;
      const result = await api.libraryWriteTags(track.path, meta, mark);
      const moved = result.newPath !== result.oldPath;
      notify(moved ? `Tags saved; the file moved to ${result.newPath}` : 'Tags saved', 'success');
      onClose();
      onSaved();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={track !== null}
      onOpenChange={(_, data) => {
        if (!data.open && !busy) {
          onClose();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Edit tags</DialogTitle>
          <DialogContent className={common.column}>
            <div className={`${common.muted} ${common.monospace}`}>{track?.fileName}</div>
            <TrackForm value={meta} onChange={setMeta} disabled={busy} />
            <Checkbox
              label="Cover"
              checked={cover.isCover}
              disabled={busy}
              onChange={(_, data) => setCover({ ...cover, isCover: data.checked === true })}
            />
            <Field label="Original artist" hint="Whose song it was originally, when it is known.">
              <Input
                value={cover.originalArtist}
                disabled={busy || !cover.isCover}
                maxLength={500}
                placeholder="Not named"
                onChange={(_, data) => setCover({ ...cover, originalArtist: data.value })}
              />
            </Field>
            <div className={common.muted}>
              Belongs at <span className={common.monospace}>{target || '(nothing yet)'}</span>
            </div>
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary" disabled={busy}>
                Cancel
              </Button>
            </DialogTrigger>
            <Button
              appearance="primary"
              icon={busy ? <Spinner size="tiny" /> : undefined}
              disabled={!isTrackMetaValid(meta)}
              onClick={() => void save()}
            >
              Save
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

import { useEffect, useState } from 'react';
import type { AlbumDetail, AlbumEdit, AlbumPatch } from '../lib/types';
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
  Spinner,
  makeStyles,
} from '@fluentui/react-components';

import { api } from '../lib/api';
import { useRitsu } from '../lib/ritsu';
import { useCommonStyles } from '../components/styles';

const useStyles = makeStyles({
  form: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', width: '400px', maxWidth: '80vw' },
  wide: { gridColumn: '1 / -1' },
});

function count(text: string): number {
  const value = Number.parseInt(text.trim(), 10);
  return text.trim() && Number.isFinite(value) ? Math.min(9999, Math.max(0, value)) : 0;
}

interface EditAlbumDialogProps {
  /** The album to edit; `null` keeps the dialog closed. */
  album: AlbumDetail | null;
  /** `"(no album)"` and the like are placeholders, not a tag. */
  isPlaceholder: boolean;
  onClose: () => void;
  onSaved: (result: AlbumEdit) => void;
}

/**
 * Changes the tags that all of an album's tracks share: its name, its
 * artist, the year and the genre. Only what was changed is written, and the
 * tracks are re-filed to match.
 */
export function EditAlbumDialog({ album, isPlaceholder, onClose, onSaved }: EditAlbumDialogProps) {
  const styles = useStyles();
  const common = useCommonStyles();
  const { report } = useRitsu();
  const first = album?.tracks[0]?.meta;
  const [albumName, setAlbumName] = useState('');
  const [artist, setArtist] = useState('');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAlbumName(album && !isPlaceholder ? album.name : '');
    setArtist(first?.albumArtist ?? '');
    setYear(first?.year ? String(first.year) : '');
    setGenre(album?.genre ?? '');
  }, [album, isPlaceholder, first]);

  const save = async () => {
    if (!album) {
      return;
    }
    const patch: AlbumPatch = {};
    const original = {
      album: isPlaceholder ? '' : album.name,
      albumArtist: first?.albumArtist ?? '',
      year: first?.year ?? 0,
      genre: album.genre,
    };
    if (albumName.trim() !== original.album) {
      patch.album = albumName.trim();
    }
    if (artist.trim() !== original.albumArtist) {
      patch.albumArtist = artist.trim();
    }
    if (count(year) !== original.year) {
      patch.year = count(year);
    }
    if (genre.trim() !== original.genre) {
      patch.genre = genre.trim();
    }
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      onSaved(await api.libraryEditAlbum(album.path, patch));
      onClose();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={album !== null}
      onOpenChange={(_, data) => {
        if (!data.open && !busy) {
          onClose();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Edit album</DialogTitle>
          <DialogContent className={common.column}>
            <div className={styles.form}>
              <Field
                className={styles.wide}
                label="Album"
                hint="Leave it empty to file these tracks under the artist only."
              >
                <Input value={albumName} disabled={busy} onChange={(_, data) => setAlbumName(data.value)} />
              </Field>
              <Field
                className={styles.wide}
                label="Album artist"
                hint="Players group an album by this. Leave it empty to use each track's artist."
              >
                <Input value={artist} disabled={busy} onChange={(_, data) => setArtist(data.value)} />
              </Field>
              <Field label="Year">
                <Input
                  type="number"
                  min={0}
                  max={9999}
                  value={year}
                  disabled={busy}
                  onChange={(_, data) => setYear(data.value)}
                />
              </Field>
              <Field label="Genre">
                <Input value={genre} disabled={busy} onChange={(_, data) => setGenre(data.value)} />
              </Field>
            </div>
            {album && (
              <span className={common.muted}>
                Applies to all {album.tracks.length} {album.tracks.length === 1 ? 'track' : 'tracks'} in this
                folder, and moves them to where the folder layout puts them.
              </span>
            )}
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
              disabled={busy}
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

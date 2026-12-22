import type { ChangeEvent } from 'react';
import { Field, Input, makeStyles } from '@fluentui/react-components';
import { ARTISTS_HINT, hasArtists, type TrackMeta } from '@ritsu/protocol';

/** The tags of a track that are plain text. */
type TextField = 'title' | 'artist' | 'album' | 'albumArtist' | 'genre';

/** A track can only be saved once it has something to be called and someone to call it by, whoever of several that is. */
export function isTrackMetaValid(meta: TrackMeta): boolean {
  return meta.title.trim().length > 0 && hasArtists(meta.artist);
}

const useStyles = makeStyles({
  form: { display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: '12px', rowGap: '12px' },
  wide: { gridColumn: '1 / -1' },
});

interface TrackFormProps {
  value: TrackMeta;
  onChange: (meta: TrackMeta) => void;
  disabled?: boolean;
}

function parseCount(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? Math.min(9999, Math.max(0, parsed)) : null;
}

/** The editable tags of one track. */
export function TrackForm({ value, onChange, disabled = false }: TrackFormProps) {
  const styles = useStyles();
  const set = (patch: Partial<TrackMeta>) => onChange({ ...value, ...patch });
  const text = (field: TextField) => (_event: ChangeEvent<HTMLInputElement>, data: { value: string }) =>
    onChange({ ...value, [field]: data.value });

  return (
    <div className={styles.form}>
      <Field
        className={styles.wide}
        label="Title"
        required
        validationState={value.title.trim() ? 'none' : 'error'}
        validationMessage={value.title.trim() ? undefined : 'The track needs a title.'}
      >
        <Input value={value.title} disabled={disabled} onChange={text('title')} />
      </Field>
      <Field
        className={styles.wide}
        label="Artist"
        required
        hint={ARTISTS_HINT}
        validationState={hasArtists(value.artist) ? 'none' : 'error'}
        validationMessage={hasArtists(value.artist) ? undefined : 'The track needs an artist.'}
      >
        <Input value={value.artist} disabled={disabled} onChange={text('artist')} />
      </Field>
      <Field className={styles.wide} label="Album">
        <Input value={value.album} disabled={disabled} onChange={text('album')} />
      </Field>
      <Field label="Album artist" hint={ARTISTS_HINT}>
        <Input value={value.albumArtist} disabled={disabled} onChange={text('albumArtist')} />
      </Field>
      <Field label="Genre">
        <Input value={value.genre} disabled={disabled} onChange={text('genre')} />
      </Field>
      <Field label="Track number">
        <Input
          type="number"
          min={0}
          max={9999}
          value={value.trackNumber === null ? '' : String(value.trackNumber)}
          disabled={disabled}
          onChange={(_, data) => set({ trackNumber: parseCount(data.value) })}
        />
      </Field>
      <Field label="Year">
        <Input
          type="number"
          min={0}
          max={9999}
          value={value.year === null ? '' : String(value.year)}
          disabled={disabled}
          onChange={(_, data) => set({ year: parseCount(data.value) })}
        />
      </Field>
    </div>
  );
}

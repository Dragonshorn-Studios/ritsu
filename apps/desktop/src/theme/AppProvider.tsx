import type { CSSProperties, ReactNode } from 'react';
import { FluentProvider, type Theme } from '@fluentui/react-components';

/**
 * Fills the window and stays transparent, so that the Windows material
 * behind it shows. The size goes on as `style`, not as a class: Fluent
 * copies the provider's class onto every portal it opens, and one with
 * `height: 100%` made each tooltip's container a sheet over the whole
 * window that stole the hover from the icon under the cursor.
 */
const PROVIDER_STYLE: CSSProperties = { height: '100%', backgroundColor: 'transparent' };

/** The root of everything the window shows. Tooltips and dialogs open inside it. */
export function AppProvider({ theme, children }: { theme: Theme; children: ReactNode }) {
  return (
    <FluentProvider theme={theme} style={PROVIDER_STYLE}>
      {children}
    </FluentProvider>
  );
}

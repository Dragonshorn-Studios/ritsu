/**
 * The extension's background script. Its only job is the context menu: a
 * right-click on a link to a YouTube video, a SoundCloud track, or a playlist
 * or set of either sends it to Ritsu, and a badge on the toolbar icon says
 * whether that worked. A track is sent as it is; a list is read first and its
 * tracks sent together under the list's name. Anything needing an
 * explanation opens in the popup instead.
 */
import { siteOf, tooOldFor } from '@ritsu/protocol';

import { extension } from '../shared/browser';
import { LINK_MATCH_PATTERNS, classifyLink } from '../shared/links';
import { RitsuConnection } from '../shared/native';
import { menuDownload } from '../popup/page';

const MENU_ID = 'ritsu-download-link';
/** How long the verdict stays on the badge. */
const BADGE_MS = 2500;

extension.runtime.onInstalled.addListener(() => {
  extension.contextMenus.create({
    id: MENU_ID,
    title: 'Download audio with Ritsu',
    contexts: ['link'],
    targetUrlPatterns: LINK_MATCH_PATTERNS,
  });
});

extension.contextMenus.onClicked.addListener((info) => {
  const url = info.linkUrl;
  if (info.menuItemId !== MENU_ID || !url || classifyLink(url) === 'other') {
    return;
  }
  void send(url);
});

async function send(url: string) {
  await badge('+');
  let verdict = '!';
  // The host starts the app when it is not running, which can take a while.
  const connection = RitsuConnection.open(
    () => undefined,
    () => undefined,
  );
  try {
    if (siteOf(url) === 'soundcloud') {
      // An app from before SoundCloud would read the link as it reads any
      // other site's, and may keep 30 seconds of a track for the whole of it.
      const tooOld = tooOldFor((await connection.ping()).sites, url);
      if (tooOld) {
        throw new Error(tooOld);
      }
    }
    // Without tags, the app works them out from the track's own metadata.
    const { items, batchTitle } = await menuDownload({ probe: (link) => connection.probe(link) }, url);
    await connection.enqueue(items, batchTitle);
    verdict = '✓';
  } catch (error) {
    console.error('Ritsu could not take the link', error);
  } finally {
    connection.close();
    await badge(verdict);
    setTimeout(() => void badge(''), BADGE_MS);
  }
}

async function badge(text: string) {
  try {
    await extension.action.setBadgeText({ text });
  } catch {
    // A badge is decoration; nothing to do if it is refused.
  }
}

/**
 * The extension's background script. Its only job is the context menu: a
 * right-click on a YouTube link sends the video to Ritsu, and a badge on the
 * toolbar icon says whether that worked. Anything needing an explanation
 * opens in the popup instead.
 */
import { RitsuConnection } from '../shared/native';
import { YOUTUBE_MATCH_PATTERNS, classifyLink } from '../shared/youtube';
import { extension } from '../shared/browser';

const MENU_ID = 'ritsu-download-link';
/** How long the verdict stays on the badge. */
const BADGE_MS = 2500;

extension.runtime.onInstalled.addListener(() => {
  extension.contextMenus.create({
    id: MENU_ID,
    title: 'Download audio with Ritsu',
    contexts: ['link'],
    targetUrlPatterns: YOUTUBE_MATCH_PATTERNS,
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
    // Without tags, the app works them out from the video's own metadata.
    await connection.enqueue([{ url, track: null }]);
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

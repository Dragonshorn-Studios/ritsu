/**
 * The few extension APIs Ritsu uses, typed once.
 *
 * Chrome and Firefox both expose `chrome`. Firefox additionally has
 * `browser`, whose methods return promises, while Firefox's `chrome` methods
 * historically only took callbacks. Preferring `browser` means every call
 * here can simply be awaited.
 */
export interface Tab {
  id?: number;
  /** Only present for pages the extension has permission to see. */
  url?: string;
  title?: string;
}

export interface Listener<T> {
  addListener(listener: (argument: T) => void): void;
}

/** A native messaging port, as both browsers expose it. */
export interface Port {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: Listener<unknown>;
  onDisconnect: Listener<void>;
}

export interface MenuClick {
  menuItemId: string | number;
  /** The link's address when the menu was opened on a link. */
  linkUrl?: string;
}

export interface ExtensionApi {
  runtime: {
    /** This copy's extension id. */
    id: string;
    /** Throws when no host of that name is registered with the browser. */
    connectNative(hostName: string): Port;
    /** Set inside an event listener when the port broke off. */
    lastError?: { message?: string } | undefined;
    onInstalled: Listener<unknown>;
  };
  tabs: { query(query: { active: boolean; currentWindow: boolean }): Promise<Tab[]> };
  contextMenus: {
    create(properties: { id: string; title: string; contexts: string[]; targetUrlPatterns: string[] }): void;
    onClicked: Listener<MenuClick>;
  };
  action: { setBadgeText(details: { text: string }): Promise<void> };
  /** Storage that lasts as long as the browser runs, and no longer. */
  storage: {
    session: {
      get(keys: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
}

const globals = globalThis as unknown as { browser?: ExtensionApi; chrome?: ExtensionApi };
const source = globals.browser ?? globals.chrome;
if (!source) {
  throw new Error('This is not an extension page: neither `browser` nor `chrome` exists.');
}

export const extension: ExtensionApi = source;

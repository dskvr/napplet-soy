import { studioRoute } from '../../../studio/navigation';
import type { BrowserStudioViewProps } from '../../../studio/browser-studio';

export type StudioMode = 'browser' | 'hosted';

export const STUDIO_MODE_STORAGE_KEY = 'napplet:studio-mode';

export function parseStudioMode(value: string | null | undefined): StudioMode | null {
  if (value === 'browser' || value === 'hosted') return value;
  return null;
}

function isHostedDeepLink(url: URL): boolean {
  const route = studioRoute(url);
  return route.view === 'project' || (route.view === 'create' && Boolean(route.source));
}

/**
 * True when the URL explicitly pins a Studio mode (`?mode=browser|hosted`)
 * or targets a Hosted Studio draft UUID (`/studio/<uuid>`) or remix source (`/studio/create?source=...`).
 */
export function hasExplicitStudioMode(url: URL): boolean {
  if (parseStudioMode(url.searchParams.get('mode'))) return true;
  return isHostedDeepLink(url);
}

/**
 * Resolve the active Studio mode from URL and optional saved preference.
 * Precedence:
 * 1. Explicit `?mode=browser` or `?mode=hosted` query parameter.
 * 2. Direct Hosted Studio draft (`/studio/<uuid>`) or remix source (`/studio/create?source=...`) link.
 * 3. Saved user preference (`localStorage`).
 * 4. Default to `'browser'` (zero-server, works immediately even as a guest).
 */
export function resolveStudioMode(url: URL, savedMode?: string | null): StudioMode {
  const explicit = parseStudioMode(url.searchParams.get('mode'));
  if (explicit) return explicit;
  if (isHostedDeepLink(url)) return 'hosted';
  return parseStudioMode(savedMode) ?? 'browser';
}

export function readSavedStudioMode(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof globalThis.localStorage === 'object'
    ? globalThis.localStorage
    : null,
): StudioMode | null {
  try {
    return parseStudioMode(storage?.getItem(STUDIO_MODE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveStudioMode(
  mode: StudioMode,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof globalThis.localStorage === 'object'
    ? globalThis.localStorage
    : null,
): void {
  try {
    storage?.setItem(STUDIO_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

/**
 * Compute the next `/studio` URL when switching between Browser Studio and Hosted Studio.
 * Preserves `/studio/create` remix query parameters and drops a Hosted draft UUID when
 * switching to Browser Studio so no dangling server draft ID remains in the URL.
 */
export function studioModeHref(currentHref: string, nextMode: StudioMode): string {
  const url = new URL(currentHref, 'http://shell.local');
  if (url.pathname === '/studio/') url.pathname = '/studio';
  if (nextMode === 'browser' && studioRoute(url).view === 'project') {
    url.pathname = '/studio';
  }
  url.searchParams.set('mode', nextMode);
  return url.pathname + url.search + url.hash;
}

/**
 * Map `napplet.soy`'s configured `network()` Blossom and relay settings into
 * `BrowserStudioView`'s `defaults` prop while preserving every configured relay/server.
 */
export function browserStudioDefaultsFromNetwork(
  net: { relays: string[]; blossom: string[] },
  options: { siteOrigin?: string; graspOrigin?: string; local?: boolean } = {},
): NonNullable<BrowserStudioViewProps['defaults']> {
  const relays = [...new Set(net.relays.map((r) => r.trim()).filter(Boolean))].slice(0, 8);
  const blossomServers = [...new Set(net.blossom.map((b) => b.trim()).filter(Boolean))].slice(0, 8);
  const finalRelays = relays.length ? relays : ['wss://relay.napplet.soy'];
  const finalBlossom = blossomServers.length ? blossomServers : ['https://blossom.napplet.soy'];
  return {
    relay: finalRelays[0],
    relays: finalRelays,
    blossom: finalBlossom[0],
    blossomServers: finalBlossom,
    grasp: options.graspOrigin?.trim() || 'https://git.napplet.soy',
    site: options.siteOrigin?.trim() || 'https://napplet.soy',
    local: options.local,
  };
}

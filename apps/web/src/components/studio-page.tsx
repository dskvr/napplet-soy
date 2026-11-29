import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { localHost, studioRoute } from '../../../studio/navigation';
import { browserIdentity } from '../lib/browser-identity';
import { network } from '../lib/network';
import {
  browserStudioDefaultsFromNetwork,
  hasExplicitStudioMode,
  readSavedStudioMode,
  resolveStudioMode,
  saveStudioMode,
  studioModeHref,
  type StudioMode,
} from '../lib/studio-mode';
import { BrowserStudioPreview } from './browser-studio-preview';
import { useNostr } from './nostr-provider';
import { StudioDraftPreview } from './studio-draft-preview';
import { StudioOriginalPreview } from './studio-original-preview';
import { StudioPageView, type StudioPageAccount } from './studio-page-view';
import { useStudio } from './studio-provider';

export { StudioPageView, type StudioPageAccount, type StudioPageViewProps } from './studio-page-view';

export function StudioPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const identity = useNostr();
  const { client, clientError, mounted, openConnections, reconnect } = useStudio();

  const currentUrl = useMemo(
    () => new URL(location.href, 'http://shell.local'),
    [location.href],
  );
  const route = useMemo(() => studioRoute(currentUrl), [currentUrl]);
  const explicitMode = hasExplicitStudioMode(currentUrl);
  const urlMode = resolveStudioMode(currentUrl);

  const [savedMode, setSavedMode] = useState<StudioMode | null>(null);
  const [browserDefaults, setBrowserDefaults] = useState(() =>
    browserStudioDefaultsFromNetwork(network()),
  );

  useEffect(() => {
    setSavedMode(readSavedStudioMode());
    const local =
      import.meta.env.DEV &&
      window.location.protocol === 'http:' &&
      localHost(window.location.hostname);
    setBrowserDefaults(
      browserStudioDefaultsFromNetwork(network(), {
        siteOrigin: window.location.origin,
        local,
      }),
    );
  }, []);

  const mode: StudioMode = explicitMode ? urlMode : (savedMode ?? urlMode);

  const handleSelectMode = useCallback(
    (nextMode: StudioMode) => {
      saveStudioMode(nextMode);
      setSavedMode(nextMode);
      void navigate({ href: studioModeHref(location.href, nextMode) });
    },
    [location.href, navigate],
  );

  const account = useMemo<StudioPageAccount>(
    () => ({
      pubkey: identity.pubkey,
      connect: identity.connect,
      currentPubkey: () => browserIdentity().state.pubkey,
      sign: (pubkey, template) => browserIdentity().sign(pubkey, template),
    }),
    [identity.pubkey, identity.connect],
  );

  return (
    <StudioPageView
      mode={mode}
      onSelectMode={handleSelectMode}
      route={route}
      navigate={(href) => {
        void navigate({ href });
      }}
      account={account}
      browserDefaults={browserDefaults}
      client={client}
      clientError={clientError}
      mounted={mounted}
      isDev={import.meta.env.DEV}
      reconnect={reconnect}
      openConnections={openConnections}
      BrowserPreview={BrowserStudioPreview}
      OriginalPreview={StudioOriginalPreview}
      DraftPreview={StudioDraftPreview}
    />
  );
}

import { shellActivity } from '../../../../packages/runtime/src/shell-ui';
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { localStudioClient, type StudioClient } from '../../../studio/local-client';
import { localStudioOrigin } from '../../../studio/navigation';

import { useNostr } from './nostr-provider';
import { browserIdentity } from '@/lib/browser-identity';

function OpeningConnections() {
  useEffect(() => {
    const activity = shellActivity('Opening AI connection settings…');
    return activity.dismiss;
  }, []);
  return null;
}

const StudioConnections = lazy(() => import('./studio-connections'));
const StudioContext = createContext<{
  client?: StudioClient;
  clientError?: string;
  mounted: boolean;
  reconnect: () => void;
  openConnections: () => void;
}>({
  mounted: false,
  reconnect: () => {},
  openConnections: () => {},
});

/** Shared Studio session and AI connection settings; route navigation preserves drafts. */
export function StudioProvider({ children }: { children: ReactNode }) {
  const identity = useNostr();
  const [connectionAttempt, retry] = useState(0);
  const [client, setClient] = useState<StudioClient>();
  const [clientError, setClientError] = useState<string>();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let live = true;
    let dispose: (() => Promise<void>) | undefined;
    const pageHide = () => {
      void dispose?.();
    };
    window.addEventListener('pagehide', pageHide);
    setClient(undefined);
    setClientError(undefined);
    const origin = import.meta.env.DEV
      ? localStudioOrigin(window.location.origin, import.meta.env.VITE_QUICK_VIBE_PORT || '4195')
      : undefined;
    if (origin) setClient(localStudioClient(origin));
    else if (identity.pubkey) {
      const pubkey = identity.pubkey;
      void import('../../../studio/hosted-client')
        .then(({ hostedStudioClient }) => {
          if (!live) return;
          const hosted = hostedStudioClient(window.location.origin, {
            pubkey,
            currentPubkey: () => browserIdentity().state.pubkey ?? undefined,
            sign: (key, template) => browserIdentity().sign(key, template),
          });
          dispose = hosted.close;
          setClient(hosted);
        })
        .catch((error) => {
          if (!live) return;
          setClientError(
            error instanceof Error ? error.message : 'Hosted Studio is unavailable on this origin.',
          );
        });
    }
    setMounted(true);
    return () => {
      live = false;
      window.removeEventListener('pagehide', pageHide);
      void dispose?.();
    };
  }, [identity.pubkey, connectionAttempt]);
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      const target = trigger.current?.isConnected
        ? trigger.current
        : document.getElementById('identity-button');
      target?.focus();
    });
  };
  return (
    <StudioContext.Provider
      value={{
        client,
        clientError,
        mounted,
        reconnect: () => retry((n) => n + 1),
        openConnections: () => {
          trigger.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          setOpen(true);
        },
      }}
    >
      {children}
      {open && client && (
        <Suspense fallback={<OpeningConnections />}>
          <StudioConnections client={client} close={close} />
        </Suspense>
      )}
    </StudioContext.Provider>
  );
}

export const useStudio = () => useContext(StudioContext);

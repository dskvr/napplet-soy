import type React from 'react';
import { useId } from 'react';
import { Link } from '@tanstack/react-router';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import {
  BrowserStudioView,
  type BrowserStudioPreviewProps,
  type BrowserStudioViewProps,
} from '../../../studio/browser-studio';
import type { StudioClient } from '../../../studio/local-client';
import type { StudioRoute } from '../../../studio/navigation';
import { StudioApp } from '../../../studio/ui';
import { studioModeHref, type StudioMode } from '../lib/studio-mode';

const STUDIO_MODES: ReadonlyArray<{
  id: StudioMode;
  label: string;
  badge: string;
  summary: string;
}> = [
  {
    id: 'browser',
    label: 'Browser Studio',
    badge: 'Zero-server',
    summary:
      'Runs locally in your browser (IndexedDB Git + WASM compiler). Works as a guest; BYOK AI keys stay strictly in this browser.',
  },
  {
    id: 'hosted',
    label: 'Hosted Studio',
    badge: 'Server',
    summary:
      'NIP-98 HTTPS + SSE server workspace with isolated container builds and native NIP-5D draft previews.',
  },
];

export type StudioPageAccount = {
  pubkey: string | null;
  currentPubkey: () => string | null;
  connect: () => Promise<void>;
  sign: (pubkey: string, template: EventTemplate) => Promise<NostrEvent>;
};

export type StudioPageViewProps = {
  mode: StudioMode;
  onSelectMode: (mode: StudioMode) => void;
  route: StudioRoute;
  navigate: (href: string) => void;
  account: StudioPageAccount;
  browserDefaults: NonNullable<BrowserStudioViewProps['defaults']>;
  client?: StudioClient;
  clientError?: string;
  mounted: boolean;
  isDev: boolean;
  reconnect: () => void;
  openConnections: () => void;
  BrowserPreview?: React.ComponentType<BrowserStudioPreviewProps>;
  OriginalPreview?: React.ComponentType<{ source: string }>;
  DraftPreview?: React.ComponentType<{ url: string; title: string; client: StudioClient }>;
};

export function StudioPageView({
  mode,
  onSelectMode,
  route,
  navigate,
  account,
  browserDefaults,
  client,
  clientError,
  mounted,
  isDev,
  reconnect,
  openConnections,
  BrowserPreview,
  OriginalPreview,
  DraftPreview,
}: StudioPageViewProps) {
  const uid = useId();
  const activeMeta = STUDIO_MODES.find((item) => item.id === mode) ?? STUDIO_MODES[0];

  // Selection by activation: arrow keys move focus between mode tabs without
  // immediately booting WASM workers or opening a Hosted Studio SSE/NIP-98 session.
  const handleModeTabKeyDown = (event: React.KeyboardEvent, index: number) => {
    let nextIndex = index;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % STUDIO_MODES.length;
    else if (event.key === 'ArrowLeft')
      nextIndex = (index - 1 + STUDIO_MODES.length) % STUDIO_MODES.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = STUDIO_MODES.length - 1;
    else return;
    event.preventDefault();
    document.getElementById(`${uid}-mode-${STUDIO_MODES[nextIndex].id}`)?.focus();
  };

  const renderHostedContent = () => {
    if (!mounted)
      return (
        <p role="status" className="studio-mode-status">
          Opening Hosted Studio…
        </p>
      );
    if (client) {
      return (
        <StudioApp
          key={client.mode === 'hosted' ? account.pubkey : 'local'}
          reconnect={reconnect}
          client={client}
          openConnections={openConnections}
          OriginalPreview={OriginalPreview}
          DraftPreview={DraftPreview}
          route={route}
          navigate={(href) =>
            navigate(href.startsWith('/studio') ? studioModeHref(href, 'hosted') : href)
          }
          account={account}
        />
      );
    }
    if (clientError) {
      return (
        <section className="create-page">
          <h1>Hosted Studio unavailable</h1>
          <p role="alert">{clientError}</p>
          <div className="studio-mode-gate-actions">
            <button type="button" onClick={reconnect}>
              Retry Hosted Studio
            </button>
            <button
              type="button"
              className="studio-mode-secondary"
              onClick={() => onSelectMode('browser')}
            >
              Switch to Browser Studio (zero-server)
            </button>
          </div>
        </section>
      );
    }
    if (!isDev && account.pubkey) {
      return (
        <p role="status" className="studio-mode-status">
          Opening your Hosted Studio…
        </p>
      );
    }
    if (!isDev) {
      return (
        <section className="create-page">
          <h1>Hosted Studio</h1>
          <p>
            Connect your Nostr account to open your private server drafts, isolated container
            builds, and saved AI connections.
          </p>
          <div className="studio-mode-gate-actions">
            <button type="button" onClick={() => void account.connect()}>
              Connect account
            </button>
            <button
              type="button"
              className="studio-mode-secondary"
              onClick={() => onSelectMode('browser')}
            >
              Use Browser Studio without signing in →
            </button>
          </div>
        </section>
      );
    }
    return (
      <section className="create-page">
        <span className="eyebrow">YOUR IDEAS, A PLACE TO GROW</span>
        <h1>Hosted Studio · local server</h1>
        <p>
          Start the local Studio server with <code>bun run studio</code> alongside the shell, or
          switch to Browser Studio to build immediately in this browser with zero server setup.
        </p>
        <p>
          <a href="https://github.com/soytec/napplet-soy/blob/main/docs/QUICK-VIBE.md#start">
            Local Studio setup and requirements →
          </a>
        </p>
        <div className="studio-mode-gate-actions">
          <button type="button" onClick={() => onSelectMode('browser')}>
            Switch to Browser Studio (zero-server)
          </button>
          <Link to="/create" hash="local-soyli">
            Use soyLI locally →
          </Link>
        </div>
      </section>
    );
  };

  return (
    <div className="studio-modes-shell" data-studio-mode={mode}>
      <div className="studio-mode-bar">
        <div className="studio-mode-tablist" role="tablist" aria-label="Studio mode">
          {STUDIO_MODES.map((item, index) => {
            const selected = mode === item.id;
            return (
              <button
                key={item.id}
                id={`${uid}-mode-${item.id}`}
                type="button"
                role="tab"
                className="studio-mode-tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelectMode(item.id)}
                onKeyDown={(event) => handleModeTabKeyDown(event, index)}
              >
                <span className="studio-mode-tab-label">{item.label}</span>
                <span className="studio-mode-badge">{item.badge}</span>
              </button>
            );
          })}
        </div>
        <p className="studio-mode-summary">{activeMeta.summary}</p>
      </div>

      <div
        className="studio-mode-panel"
        role="tabpanel"
        aria-labelledby={`${uid}-mode-${mode}`}
      >
        {mode === 'browser' ? (
          <BrowserStudioView
            workspaceId="default"
            account={account}
            defaults={browserDefaults}
            Preview={BrowserPreview}
          />
        ) : (
          renderHostedContent()
        )}
      </div>
    </div>
  );
}

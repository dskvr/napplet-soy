import { useCallback, useEffect, useRef, useState } from 'react';
import { Expand, Minimize, RotateCcw } from 'lucide-react';
import { PLAYER_ALLOW, PLAYER_SANDBOX } from '../../../../packages/runtime/src';
import { shellTheme } from '../../../../packages/runtime/src/appearance';
import type { NappletConfig } from '../../../../packages/runtime/src/config-session';
import { fileDownloads } from '../../../../packages/runtime/src/file-downloads';
import { FilePicker } from '../../../../packages/runtime/src/file-picker';
import type { ExportFile } from '../../../../packages/runtime/src/filesystem';
import {
  attachNappletHost,
  revocationMessage,
  type HostPrompt,
} from '../../../../packages/runtime/src/host';
import { MediaControls } from '../../../../packages/runtime/src/media-controls';
import type { NappletMedia } from '../../../../packages/runtime/src/media-session';
import { SettingsControl } from '../../../../packages/runtime/src/settings-panel';
import { presentShellDialog } from '../../../../packages/runtime/src/shell-ui';
import { AgentToolsControl } from '../../../../packages/runtime/src/webmcp/control';
import type { NappletTools } from '../../../../packages/runtime/src/webmcp/session';
import type { BrowserStudioPreviewProps } from '../../../studio/browser-studio';
import { browserIdentity } from '../lib/browser-identity';
import { cvmWalletPayments } from '../lib/cvm-wallet-payments';
import { network } from '../lib/network';
import { playback } from '../lib/playback-coordinator';
import { usePlayerPresentation } from '../lib/use-player-presentation';
import { useNostr } from './nostr-provider';
import { PlayerChrome } from './player-chrome';
import { SoybertWalk } from './soybert-walk';
import { Button } from './ui/button';
import { useWallet } from './wallet/wallet-provider';

function BrowserStudioFileExports({ files }: { files: ExportFile[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const downloads = useRef<ReturnType<typeof fileDownloads> | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    downloads.current = fileDownloads(ref.current);
    return () => {
      downloads.current?.close();
      downloads.current = null;
    };
  }, []);
  useEffect(() => {
    downloads.current?.update(files);
  }, [files]);
  return (
    <div ref={ref} className="host-files" aria-label="Session downloads" hidden={!files.length} />
  );
}

/**
 * Native napplet.soy NIP-5D srcdoc player preview for Zero-Server Browser Studio.
 * Uses the shell's configured Blossom/relay settings, optional active Nostr account,
 * player chrome, fullscreen presentation, media/settings/tool controls, and host prompts
 * without requiring or contacting any Hosted Studio backend.
 */
export function BrowserStudioPreview({
  srcdoc,
  artifact,
  title,
  workspaceId,
  declaration,
  previewKey,
  compileError,
  revocation,
  relays,
  blossomServers,
  local,
  onReload,
  onRevoked,
}: BrowserStudioPreviewProps) {
  const { pubkey } = useNostr();
  const wallet = useWallet();
  const walletRef = useRef(wallet);
  walletRef.current = wallet;
  const currentPubkey = useRef(pubkey);
  const host = useRef<ReturnType<typeof attachNappletHost> | undefined>(undefined);
  const wrapper = useRef<HTMLDivElement>(null);
  const owner = useRef({});
  const [stopped, setStopped] = useState(false);
  const [prompt, setPrompt] = useState<HostPrompt | null>(null);
  const [exports, setExports] = useState<ExportFile[]>([]);
  const [agentTools, setAgentTools] = useState<NappletTools | null>(null);
  const [configuration, setConfiguration] = useState<NappletConfig | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [media, setMedia] = useState<NappletMedia | null>(null);

  const focusPrompt = useCallback((node: HTMLDialogElement | null) => {
    if (!node) return;
    const dispose = presentShellDialog(node);
    node.querySelector<HTMLButtonElement>('button')?.focus();
    return dispose;
  }, []);

  useEffect(() => {
    currentPubkey.current = pubkey;
    host.current?.updateIdentity(pubkey);
  }, [pubkey]);

  useEffect(() => {
    setStopped(false);
    setExports([]);
    setPrompt(null);
    setAgentTools(null);
    setConfiguration(null);
    setMedia(null);
  }, [srcdoc, previewKey]);

  const { expanded, fullscreen, enterNative, exitNative, leave, escape } = usePlayerPresentation(
    wrapper,
    false,
    settingsOpen || prompt !== null,
  );
  const escapeCurrent = useRef(escape);
  escapeCurrent.current = escape;

  const activeDoc = stopped ? '' : srcdoc;

  useEffect(() => {
    if (!activeDoc) return;
    const token = owner.current;
    playback.claim(token, 'napplet', () => {
      host.current?.close();
      host.current = undefined;
      setStopped(true);
    });
    return () => playback.release(token);
  }, [activeDoc]);

  const latest = useRef({
    relays,
    blossomServers,
    local,
    title,
    declaration,
    onRevoked,
  });
  latest.current = {
    relays,
    blossomServers,
    local,
    title,
    declaration,
    onRevoked,
  };

  // Keep bindFrame identity stable across parent re-renders (editor typing, dialog edits)
  // so React never detaches and breaks the live NIP-5D MessagePort channel.
  const bindFrame = useCallback(
    (node: HTMLIFrameElement | null) => {
      host.current?.close();
      host.current = undefined;
      if (!node || !artifact || !activeDoc) return;
      const cfg = latest.current;
      const configured = network();
      const mergedRelays = [...new Set([...cfg.relays, ...configured.relays])].slice(0, 8);
      const mergedBlossom = [...new Set([...cfg.blossomServers, ...configured.blossom])].slice(
        0,
        8,
      );
      host.current = attachNappletHost({
        cvmPayments: cvmWalletPayments(
          () => walletRef.current.runtime,
          (fn) => walletRef.current.run(fn),
        ),
        escape: () => escapeCurrent.current(),
        theme: shellTheme,
        frame: node,
        mouseSurface: node.parentElement ?? undefined,
        identity: `browser-studio:${workspaceId}`,
        manifestId: artifact.artifactHash,
        servers: mergedBlossom,
        localServers: cfg.local ? mergedBlossom : configured.blossom,
        relays: mergedRelays,
        actionRelays: mergedRelays,
        uploadServers: mergedBlossom,
        title: cfg.title || 'Browser Studio preview',
        sign: (key, event) => browserIdentity().sign(key, event),
        pubkey: currentPubkey.current,
        prompt: setPrompt,
        files: setExports,
        declaration: cfg.declaration,
        agentTools: setAgentTools,
        configuration: setConfiguration,
        media: setMedia,
        revoked: (reason) => {
          host.current = undefined;
          latest.current.onRevoked(revocationMessage(reason, 'creator'));
        },
      });
    },
    [artifact, activeDoc, workspaceId],
  );

  const label = title || 'Browser Studio preview';

  return (
    <div className="studio-original-preview" data-browser-studio-player="native-nip5d">
      <div className="player-slot">
        <div
          ref={wrapper}
          tabIndex={-1}
          className={`player-wrap player-embedded${expanded ? ' player-expanded' : ''}`}
        >
          <div className="player-stage">
            {activeDoc ? (
              <iframe
                key={previewKey}
                ref={bindFrame}
                className="browser-studio-frame"
                title="Browser Studio live napplet preview"
                srcDoc={activeDoc}
                sandbox={PLAYER_SANDBOX}
                inert={prompt !== null || settingsOpen}
                allow={PLAYER_ALLOW}
                referrerPolicy="no-referrer"
              />
            ) : revocation ? (
              <div className="player-message" role="alert">
                <p>{revocation}</p>
                <Button variant="outline" onClick={onReload}>
                  Reload preview
                </Button>
              </div>
            ) : stopped ? (
              <div className="player-message" role="status">
                <p>Preview paused because another napplet started playing.</p>
                <Button variant="outline" onClick={onReload}>
                  Resume preview
                </Button>
              </div>
            ) : (
              <div className="player-message player-loading" role="status">
                <SoybertWalk />
                <span>Compiling local NIP-5D preview…</span>
              </div>
            )}
            {prompt && (
              <dialog
                className="host-prompt"
                onCancel={(event) => {
                  event.preventDefault();
                  prompt.dismiss();
                }}
                aria-label="Browser Studio preview permission"
                ref={focusPrompt}
              >
                <strong>
                  {prompt.kind === 'files'
                    ? 'Choose files'
                    : prompt.kind === 'action'
                      ? 'Approve public action'
                      : prompt.kind === 'upload'
                        ? 'Approve public upload'
                        : prompt.kind === 'media'
                          ? 'Ready to listen?'
                          : prompt.kind === 'save'
                            ? 'Save a file from this napplet?'
                            : prompt.kind === 'multiplayer'
                              ? 'Allow multiplayer connections?'
                              : prompt.kind === 'network'
                                ? 'Connect this napplet?'
                                : 'Open this link?'}
                </strong>
                <p
                  style={{
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    maxHeight: '35vh',
                    overflowY: 'auto',
                  }}
                >
                  {prompt.value}
                </p>
                <FilePicker prompt={prompt} />
                <div>
                  <Button variant="outline" onClick={() => prompt.answer(false)}>
                    {prompt.kind === 'multiplayer' ? 'Block' : 'Cancel'}
                  </Button>
                  {prompt.kind === 'files' ? null : prompt.kind !== 'link' ? (
                    <Button onClick={() => prompt.answer(true)}>Allow</Button>
                  ) : (
                    <Button asChild>
                      <a
                        href={prompt.value}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => prompt.answer(true)}
                      >
                        Open link
                      </a>
                    </Button>
                  )}
                </div>
              </dialog>
            )}
          </div>
          <BrowserStudioFileExports files={exports} />
          <PlayerChrome
            expanded={expanded || true}
            embedded={!expanded}
            blocked={prompt !== null || settingsOpen}
            title={label}
            description="Zero-server local preview"
            returnLabel="Back to Browser Studio"
            onExit={leave}
          >
            {media && <MediaControls media={media} />}
            <div className="player-controls">
              <span>
                {activeDoc ? (
                  <>
                    <span className="status-dot" />
                    Playing · local NIP-5D build
                  </>
                ) : (
                  'Local NIP-5D preview'
                )}
              </span>
              <div>
                <AgentToolsControl session={agentTools} />
                {configuration && (
                  <SettingsControl
                    session={configuration}
                    container={wrapper.current}
                    title={label}
                    iconOnly
                    onOpenChange={setSettingsOpen}
                  />
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={!artifact}
                  aria-label="Restart preview"
                  title="Restart preview"
                  onClick={onReload}
                >
                  <RotateCcw size={16} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={fullscreen || expanded ? 'Exit fullscreen' : 'Fullscreen'}
                  onClick={() => {
                    if (document.fullscreenElement === wrapper.current) {
                      exitNative();
                      return;
                    }
                    if (expanded) {
                      leave();
                      return;
                    }
                    enterNative();
                  }}
                >
                  {fullscreen || expanded ? <Minimize size={17} /> : <Expand size={17} />}
                </Button>
              </div>
            </div>
          </PlayerChrome>
        </div>
      </div>
      {compileError && (
        <p className="browser-studio-alert" role="alert">
          {compileError}
        </p>
      )}
    </div>
  );
}

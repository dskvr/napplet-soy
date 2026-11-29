import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Expand, Minimize, RotateCcw } from 'lucide-react';
import shim from '@napplet/shim/prelude.global?raw';
import { MAX_READ_ARTIFACT_BYTES } from '../../../../packages/protocol/src/artifact';
import { readBytes } from '../../../../packages/client/src/bytes';
import { MAX_RESOURCE_BYTES } from '../../../../packages/client/src/resource-limits';
import {
  PLAYER_ALLOW,
  PLAYER_SANDBOX,
  verifiedDocument,
} from '../../../../packages/runtime/src';
import { nappletPrelude } from '../../../../packages/runtime/src/prelude';
import {
  attachNappletHost,
  revocationMessage,
  type HostPrompt,
} from '../../../../packages/runtime/src/host';
import { declaredConfig } from '../../../../packages/runtime/src/config-schema';
import type { NappletConfig } from '../../../../packages/runtime/src/config-session';
import type { ExportFile } from '../../../../packages/runtime/src/filesystem';
import { fileDownloads } from '../../../../packages/runtime/src/file-downloads';
import { FilePicker } from '../../../../packages/runtime/src/file-picker';
import { presentShellDialog } from '../../../../packages/runtime/src/shell-ui';
import { shellTheme } from '../../../../packages/runtime/src/appearance';
import { inferenceService } from '../../../../packages/runtime/src/llm-service';
import { AgentToolsControl } from '../../../../packages/runtime/src/webmcp/control';
import type { NappletTools } from '../../../../packages/runtime/src/webmcp/session';
import { SettingsControl } from '../../../../packages/runtime/src/settings-panel';
import { MediaControls } from '../../../../packages/runtime/src/media-controls';
import type { NappletMedia } from '../../../../packages/runtime/src/media-session';
import {
  draftPreviewRevisionSchema,
  type DraftPreviewRevision,
} from '../../../studio/preview-contract';
import type { StudioClient } from '../../../studio/local-client';
import { browserIdentity } from '@/lib/browser-identity';
import { cvmWalletPayments } from '@/lib/cvm-wallet-payments';
import { network } from '@/lib/network';
import { playback } from '@/lib/playback-coordinator';
import { usePlayerPresentation } from '@/lib/use-player-presentation';
import { useNostr } from './nostr-provider';
import { useStudio } from './studio-provider';
import { useWallet } from './wallet/wallet-provider';
import { PlayerChrome } from './player-chrome';
import { SoybertWalk } from './soybert-walk';
import { Button } from './ui/button';

function DraftFileExports({ files }: { files: ExportFile[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const downloads = useRef<ReturnType<typeof fileDownloads> | null>(null);
  useEffect(() => {
    downloads.current = fileDownloads(ref.current!);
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

/** Native NIP-5D player for Hosted Studio private drafts.
 * Fetches verified built HTML bytes and declared local preview assets over Bearer HTTPS
 * and renders inside an opaque-origin srcdoc sandbox without loopback preview servers. */
export function StudioDraftPreview({
  url,
  title,
  client,
}: {
  url: string;
  title: string;
  client: StudioClient;
}) {
  const { pubkey } = useNostr();
  const wallet = useWallet();
  const walletRef = useRef(wallet);
  walletRef.current = wallet;
  const studio = useStudio();
  const studioRef = useRef(studio);
  studioRef.current = studio;
  const currentPubkey = useRef(pubkey);
  const host = useRef<ReturnType<typeof attachNappletHost> | undefined>(undefined);
  const declaration = useRef<ReturnType<typeof declaredConfig>>({});
  const wrapper = useRef<HTMLDivElement>(null);
  const owner = useRef({});
  const [doc, setDoc] = useState('');
  const [revision, setRevision] = useState<DraftPreviewRevision | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [prompt, setPrompt] = useState<HostPrompt | null>(null);
  const [exports, setExports] = useState<ExportFile[]>([]);
  const [agentTools, setAgentTools] = useState<NappletTools | null>(null);
  const [configuration, setConfiguration] = useState<NappletConfig | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [media, setMedia] = useState<NappletMedia | null>(null);

  const fetchAuthed = useCallback(
    (target: string, signal: AbortSignal) => {
      if (client.fetch) return client.fetch(target, { signal });
      return fetch(target, {
        headers: { Authorization: 'Bearer ' + client.token() },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal,
      });
    },
    [client],
  );

  const focusPrompt = useCallback((node: HTMLDialogElement | null) => {
    if (!node) return;
    const dispose = presentShellDialog(node);
    node.querySelector<HTMLButtonElement>('button')?.focus();
    return dispose;
  }, []);

  useLayoutEffect(() => {
    currentPubkey.current = pubkey;
    host.current?.updateIdentity(pubkey);
  }, [pubkey]);

  const { expanded, fullscreen, enterNative, exitNative, leave, escape } = usePlayerPresentation(
    wrapper,
    false,
    settingsOpen || prompt !== null,
  );
  const escapeCurrent = useRef(escape);
  escapeCurrent.current = escape;

  useEffect(() => {
    if (!doc) return;
    const token = owner.current;
    playback.claim(token, 'napplet', () => {
      host.current?.close();
      host.current = undefined;
      setDoc('');
    });
    return () => playback.release(token);
  }, [doc]);

  useEffect(() => {
    const controller = new AbortController();
    setExports([]);
    setError('');
    setDoc('');
    setRevision(null);
    void (async () => {
      const base = url.endsWith('/') ? url : url + '/';
      const revResponse = await fetchAuthed(base + 'revision', controller.signal);
      if (!revResponse.ok)
        throw new Error(
          revResponse.status === 401 || revResponse.status === 403
            ? 'Reconnect Studio to open this private preview.'
            : 'Could not load this draft preview.',
        );
      const info = draftPreviewRevisionSchema.parse(await revResponse.json());
      const artifactResponse = await fetchAuthed(
        base + 'artifacts/' + info.artifactHash,
        controller.signal,
      );
      if (!artifactResponse.ok) throw new Error('Could not download the verified draft artifact.');
      const bytes = await readBytes(artifactResponse, MAX_READ_ARTIFACT_BYTES);
      let config: ReturnType<typeof declaredConfig> = {};
      const html = await verifiedDocument(bytes, info.artifactHash, (verifiedHtml) => {
        config = declaredConfig(verifiedHtml);
        return nappletPrelude(shim, config, undefined, true);
      });
      if (!controller.signal.aborted) {
        declaration.current = config;
        setRevision(info);
        setDoc(html);
      }
    })().catch((reason) => {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Could not load this draft preview.');
    });
    return () => controller.abort();
  }, [url, attempt, fetchAuthed]);

  const bindFrame = useCallback(
    (node: HTMLIFrameElement | null) => {
      host.current?.close();
      host.current = undefined;
      if (!node || !revision) return;
      const base = url.endsWith('/') ? url : url + '/';
      const declaredAssets = new Set(revision.assets.map((asset) => asset.hash));
      host.current = attachNappletHost({
        cvmPayments: cvmWalletPayments(
          () => walletRef.current.runtime,
          (fn) => walletRef.current.run(fn),
        ),
        llm: inferenceService(
          (path, body) => client.api(path, body),
          () => studioRef.current.openConnections(),
          'Your shell inference service',
          () => (path, body) => client.api(path, body),
        ),
        escape: () => escapeCurrent.current(),
        theme: shellTheme,
        frame: node,
        mouseSurface: node.parentElement ?? undefined,
        identity: revision.hostIdentity,
        manifestId: revision.id,
        servers: [...revision.servers, ...network().blossom],
        localServers: network().blossom,
        resolveResource: async (hash, signal) => {
          if (!declaredAssets.has(hash)) return undefined;
          const response = await fetchAuthed(base + 'assets/' + hash, signal);
          if (!response.ok) return undefined;
          return readBytes(response, MAX_RESOURCE_BYTES);
        },
        relays: [...new Set([...network().relays, ...revision.relays])].slice(0, 8),
        actionRelays: network().relays,
        uploadServers: revision.uploadServers.length ? revision.uploadServers : network().blossom,
        title: revision.title || title,
        sign: (key, event) => browserIdentity().sign(key, event),
        pubkey: currentPubkey.current,
        prompt: setPrompt,
        files: setExports,
        declaration: declaration.current,
        agentTools: setAgentTools,
        configuration: setConfiguration,
        media: setMedia,
        revoked: (reason) => {
          host.current = undefined;
          setDoc('');
          setError(revocationMessage(reason, 'viewer'));
        },
      });
    },
    [revision, url, title, client, fetchAuthed],
  );

  const label = revision?.title || title || 'Draft preview';
  return (
    <div className="studio-original-preview">
      <div className="player-slot">
        <div
          ref={wrapper}
          tabIndex={-1}
          aria-label={`${label} draft preview`}
          className={`player-wrap player-embedded${expanded ? ' player-expanded' : ''}`}
        >
          <div className="player-stage">
            {error ? (
              <div className="player-message" role="alert">
                <p>{error}</p>
                <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </Button>
              </div>
            ) : doc ? (
              <iframe
                key={attempt}
                ref={bindFrame}
                title="Playable napplet preview"
                srcDoc={doc}
                sandbox={PLAYER_SANDBOX}
                inert={prompt !== null || settingsOpen}
                allow={PLAYER_ALLOW}
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="player-message player-loading" role="status">
                <SoybertWalk />
                <span>Verifying draft preview…</span>
              </div>
            )}
            {prompt && (
              <dialog
                className="host-prompt"
                onCancel={(event) => {
                  event.preventDefault();
                  prompt.dismiss();
                }}
                role="dialog"
                aria-modal="true"
                aria-label="Draft preview permission"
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
          <DraftFileExports files={exports} />
          <PlayerChrome
            expanded={expanded || true}
            embedded={!expanded}
            blocked={prompt !== null || settingsOpen}
            title={label}
            description="Private draft preview"
            returnLabel="Back to Studio"
            onExit={leave}
          >
            {media && <MediaControls media={media} />}
            <div className="player-controls">
              <span>
                {doc ? (
                  <>
                    <span className="status-dot" />
                    Playing · verified draft
                  </>
                ) : (
                  'Private draft preview'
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
                  disabled={!doc}
                  aria-label="Restart napplet"
                  title="Restart napplet"
                  onClick={() => setAttempt((n) => n + 1)}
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
    </div>
  );
}

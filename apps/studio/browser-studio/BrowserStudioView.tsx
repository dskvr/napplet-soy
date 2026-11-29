import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import shim from '@napplet/shim/prelude.global?raw';
import { diagnose, formatDiagnostic } from '../../../packages/diagnostics/src';
import { PLAYER_ALLOW, PLAYER_SANDBOX } from '../../../packages/runtime/src';
import { shellTheme } from '../../../packages/runtime/src/appearance';
import { declaredConfig } from '../../../packages/runtime/src/config-schema';
import {
  attachNappletHost,
  revocationMessage,
  type HostPrompt,
} from '../../../packages/runtime/src/host';
import { nappletPrelude } from '../../../packages/runtime/src/prelude';
import type { GitDiff, GitSnapshot, GitView } from '../browser-git-contract';
import { resolveBrowserStudioSigner, type BrowserStudioAccount } from './account';
import type { AgentLoopEvent } from './agent-loop';
import type { BrowserCompiledArtifact } from './compiler';
import {
  BROWSER_LLM_PRESETS,
  BrowserLlmKeyStore,
  validateLlmEndpoint,
  type BrowserLlmConfig,
  type BrowserLlmProviderId,
  type LlmMessage,
} from './llm-providers';
import {
  BrowserStudioWorkspace,
  createWorkerGitPort,
  type BrowserGitPort,
} from './workspace';
import './browser-studio.css';

export type { BrowserStudioAccount } from './account';

export type BrowserStudioPreviewProps = {
  srcdoc: string;
  artifact: BrowserCompiledArtifact | null;
  title: string;
  workspaceId: string;
  declaration: ReturnType<typeof declaredConfig>;
  previewKey: number;
  compileError: string;
  revocation: string;
  relays: string[];
  blossomServers: string[];
  local?: boolean;
  onReload: () => void;
  onRevoked: (message: string) => void;
};

export type BrowserStudioViewProps = {
  workspaceId?: string;
  account?: BrowserStudioAccount;
  defaults?: {
    relay?: string;
    relays?: string[];
    blossom?: string;
    blossomServers?: string[];
    grasp?: string;
    site?: string;
    local?: boolean;
  };
  initialRemix?: {
    gitUrl?: string;
    commit?: string;
    repositoryAddress?: string;
    blossomHash?: string;
    blossomServers?: string[];
  };
  /** Optional shell-native NIP-5D player preview component (e.g. napplet.soy player chrome). */
  Preview?: React.ComponentType<BrowserStudioPreviewProps>;
  /** Optional injected Git port (for isolated browser/component tests). */
  gitPort?: BrowserGitPort;
};

type StudioTab = 'agent' | 'files' | 'changes';
type ActiveDialog = null | 'settings' | 'remix' | 'publish' | 'propose';

type ActivityEntry = {
  id: string;
  kind: 'info' | 'assistant' | 'tool' | 'compiled' | 'error';
  text: string;
};

const TABS: ReadonlyArray<{ id: StudioTab; label: string }> = [
  { id: 'agent', label: 'AI Agent' },
  { id: 'files', label: 'Files' },
  { id: 'changes', label: 'Changes & Git' },
];

function useModalDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };
    dialog.addEventListener('close', handleClose);

    // Fallback click-outside dismissal for browsers without native `closedby="any"`.
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      const onDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onUp = (e: PointerEvent) => {
        if (pressedOutside && isOutside(e)) dialog.close();
      };
      dialog.addEventListener('pointerdown', onDown);
      dialog.addEventListener('pointerup', onUp);
      return () => {
        dialog.removeEventListener('close', handleClose);
        dialog.removeEventListener('pointerdown', onDown);
        dialog.removeEventListener('pointerup', onUp);
      };
    }

    return () => dialog.removeEventListener('close', handleClose);
  }, [onClose]);

  return ref;
}

/**
 * Self-contained True Zero-Server Browser Studio view.
 * Runs Git (IndexedDB), TypeScript + esbuild-wasm compilation, BYOK LLM tool loop,
 * live NIP-5D srcdoc preview, Blossom publish, and GRASP NIP-34 proposals in the browser.
 */
export function BrowserStudioView({
  workspaceId = 'default',
  account,
  defaults,
  initialRemix,
  Preview,
  gitPort,
}: BrowserStudioViewProps) {
  const uid = useId();
  const keyStore = useMemo(() => new BrowserLlmKeyStore(), []);
  const [llmConfig, setLlmConfig] = useState<BrowserLlmConfig>(() => keyStore.get());
  const [showApiKey, setShowApiKey] = useState(false);
  const [settingsError, setSettingsError] = useState('');

  const defaultRelays = useMemo(
    () =>
      [
        ...new Set(
          [defaults?.relay, ...(defaults?.relays ?? [])].filter((v): v is string =>
            Boolean(v?.trim()),
          ),
        ),
      ].slice(0, 8),
    [defaults?.relay, defaults?.relays],
  );
  const defaultBlossomServers = useMemo(
    () =>
      [
        ...new Set(
          [defaults?.blossom, ...(defaults?.blossomServers ?? [])].filter((v): v is string =>
            Boolean(v?.trim()),
          ),
        ),
      ].slice(0, 8),
    [defaults?.blossom, defaults?.blossomServers],
  );
  const primaryDefaultRelay = defaultRelays[0] ?? 'wss://relay.napplet.soy';
  const primaryDefaultBlossom = defaultBlossomServers[0] ?? 'https://blossom.napplet.soy';
  const defaultGrasp = defaults?.grasp ?? 'https://git.napplet.soy';

  const workspaceRef = useRef<BrowserStudioWorkspace | null>(null);
  const hostRef = useRef<ReturnType<typeof attachNappletHost> | undefined>(undefined);
  const agentAbortRef = useRef<AbortController | null>(null);

  const [ready, setReady] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  const [view, setView] = useState<GitView | null>(null);
  const [activeTab, setActiveTab] = useState<StudioTab>('agent');
  const [dialog, setDialog] = useState<ActiveDialog>(null);

  // Preview state
  const [artifact, setArtifact] = useState<BrowserCompiledArtifact | null>(null);
  const [srcdoc, setSrcdoc] = useState('');
  const [previewKey, setPreviewKey] = useState(0);
  const [compileError, setCompileError] = useState('');
  const [previewRevocation, setPreviewRevocation] = useState('');
  const [hostPrompt, setHostPrompt] = useState<HostPrompt | null>(null);
  const [declaration, setDeclaration] = useState<ReturnType<typeof declaredConfig>>({});
  const declarationRef = useRef<ReturnType<typeof declaredConfig>>({});

  // Agent state
  const [prompt, setPrompt] = useState('');
  const [agentRunning, setAgentRunning] = useState(false);
  const [history, setHistory] = useState<LlmMessage[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);

  // File editor state
  const [selectedPath, setSelectedPath] = useState('src/main.ts');
  const [editorText, setEditorText] = useState('');
  const [editorOriginal, setEditorOriginal] = useState('');
  const [newFilePath, setNewFilePath] = useState('');

  // Git changes state
  const [checkpointMessage, setCheckpointMessage] = useState('Browser Studio checkpoint');
  const [activeDiff, setActiveDiff] = useState<GitDiff | null>(null);

  // Remix/Import form state
  const [remixGitUrl, setRemixGitUrl] = useState(initialRemix?.gitUrl ?? '');
  const [remixCommit, setRemixCommit] = useState(initialRemix?.commit ?? '');
  const [blossomHash, setBlossomHash] = useState(initialRemix?.blossomHash ?? '');
  const importBlossomEditedRef = useRef(Boolean(initialRemix?.blossomServers?.[0]));
  const [blossomImportServer, setBlossomImportServer] = useState(
    initialRemix?.blossomServers?.[0] ?? primaryDefaultBlossom,
  );

  // Publish form state
  const [pubTitle, setPubTitle] = useState('My Napplet');
  const [pubIdentifier, setPubIdentifier] = useState('my-napplet');
  const [pubDescription, setPubDescription] = useState('Created in Zero-Server Browser Studio.');
  const [pubTopics, setPubTopics] = useState('');
  const relayEditedRef = useRef(false);
  const blossomEditedRef = useRef(false);
  const graspEditedRef = useRef(false);
  const [pubRelay, setPubRelay] = useState(primaryDefaultRelay);
  const [pubBlossom, setPubBlossom] = useState(primaryDefaultBlossom);
  const [pubGrasp, setPubGrasp] = useState(defaultGrasp);
  const [pubIncludeSource, setPubIncludeSource] = useState(true);
  const [pubResultUrl, setPubResultUrl] = useState('');

  useEffect(() => {
    if (!relayEditedRef.current) setPubRelay(primaryDefaultRelay);
  }, [primaryDefaultRelay]);

  useEffect(() => {
    if (!blossomEditedRef.current) setPubBlossom(primaryDefaultBlossom);
    if (!importBlossomEditedRef.current) setBlossomImportServer(primaryDefaultBlossom);
  }, [primaryDefaultBlossom]);

  useEffect(() => {
    if (!graspEditedRef.current) setPubGrasp(defaultGrasp);
  }, [defaultGrasp]);

  const effectiveRelays = useMemo(
    () => [...new Set([pubRelay.trim(), ...defaultRelays].filter(Boolean))].slice(0, 8),
    [pubRelay, defaultRelays],
  );
  const effectiveBlossomServers = useMemo(
    () =>
      [...new Set([pubBlossom.trim(), ...defaultBlossomServers].filter(Boolean))].slice(0, 8),
    [pubBlossom, defaultBlossomServers],
  );

  // Propose form state
  const [propRepo, setPropRepo] = useState(initialRemix?.repositoryAddress ?? '');
  const [propBaseCommit, setPropBaseCommit] = useState(initialRemix?.commit ?? '');
  const [propBranch, setPropBranch] = useState('browser-proposal');
  const [propDescription, setPropDescription] = useState('');
  const [propAttachPreview, setPropAttachPreview] = useState(true);
  const [propResultSummary, setPropResultSummary] = useState('');

  const closeDialog = useCallback(() => setDialog(null), []);
  const settingsDialogRef = useModalDialog(dialog === 'settings', closeDialog);
  const remixDialogRef = useModalDialog(dialog === 'remix', closeDialog);
  const publishDialogRef = useModalDialog(dialog === 'publish', closeDialog);
  const proposeDialogRef = useModalDialog(dialog === 'propose', closeDialog);

  const appendActivity = useCallback((kind: ActivityEntry['kind'], text: string) => {
    setActivity((prev) => [...prev.slice(-80), { id: crypto.randomUUID(), kind, text }]);
  }, []);

  const refreshMetadata = useCallback(async (ws: BrowserStudioWorkspace) => {
    const meta = await ws.readProjectMetadata();
    setPubTitle(meta.title);
    setPubIdentifier(meta.identifier);
    setPubDescription(meta.description);
    setPubTopics((meta.topics ?? []).join(', '));
  }, []);

  const openFile = useCallback(async (ws: BrowserStudioWorkspace, path: string) => {
    try {
      const content = await ws.git.readFile(path);
      setSelectedPath(path);
      setEditorText(content);
      setEditorOriginal(content);
    } catch {
      setSelectedPath('');
      setEditorText('');
      setEditorOriginal('');
    }
  }, []);

  const enableMouseCapture = Boolean(Preview);

  const runCompile = useCallback(
    async (ws: BrowserStudioWorkspace) => {
      setCompileError('');
      setPreviewRevocation('');
      const compiled = await ws.compile(undefined, (verifiedHtml) => {
        const config = declaredConfig(verifiedHtml);
        declarationRef.current = config;
        return nappletPrelude(shim, config, undefined, enableMouseCapture);
      });
      if (compiled.ok) {
        setDeclaration(declarationRef.current);
        setArtifact(compiled.artifact);
        setSrcdoc(compiled.srcdoc);
        setPreviewKey((k) => k + 1);
      } else {
        setCompileError(compiled.error);
      }
      return compiled;
    },
    [enableMouseCapture],
  );

  // Initialize workspace in IndexedDB (seed starter automatically if empty).
  useEffect(() => {
    let live = true;
    setReady(false);
    setErrorMessage('');
    setBusyLabel('Opening browser workspace…');
    void (async () => {
      const port = gitPort ?? (await createWorkerGitPort(workspaceId, setBusyLabel));
      const ws = new BrowserStudioWorkspace(port);
      if (!live) {
        ws.dispose();
        return;
      }
      workspaceRef.current = ws;
      const opened = await ws.openOrSeedStarter({ title: 'My Napplet' });
      if (!live) return;
      setView(opened.view);
      await refreshMetadata(ws);
      if (opened.view.files.includes('src/main.ts')) {
        await openFile(ws, 'src/main.ts');
      } else if (opened.view.files[0]) {
        await openFile(ws, opened.view.files[0]);
      }
      setBusyLabel('Compiling in browser…');
      await runCompile(ws);
      if (!live) return;
      setReady(true);
      setBusyLabel('');
      setStatusMessage(
        opened.seeded
          ? 'Seeded starter workspace in IndexedDB and compiled locally.'
          : 'Restored saved browser workspace from IndexedDB.',
      );
    })().catch((error) => {
      if (!live) return;
      setReady(true);
      setBusyLabel('');
      setErrorMessage(formatDiagnostic(diagnose(error, 'open browser studio')));
    });

    return () => {
      live = false;
      agentAbortRef.current?.abort();
      hostRef.current?.close();
      hostRef.current = undefined;
      workspaceRef.current?.dispose();
      workspaceRef.current = null;
    };
  }, [workspaceId, gitPort, openFile, refreshMetadata, runCompile]);

  const accountRef = useRef(account);
  accountRef.current = account;

  const previewConfigRef = useRef({
    blossomServers: effectiveBlossomServers,
    relays: effectiveRelays,
    title: pubTitle,
    local: defaults?.local,
  });
  previewConfigRef.current = {
    blossomServers: effectiveBlossomServers,
    relays: effectiveRelays,
    title: pubTitle,
    local: defaults?.local,
  };

  useEffect(() => {
    hostRef.current?.updateIdentity(account?.pubkey ?? null);
  }, [account?.pubkey]);

  const handleReloadPreview = useCallback(() => {
    if (srcdoc) {
      setPreviewKey((k) => k + 1);
      return;
    }
    const ws = workspaceRef.current;
    if (ws) void runCompile(ws);
  }, [srcdoc, runCompile]);

  const handlePreviewRevoked = useCallback((message: string) => {
    setSrcdoc('');
    setPreviewRevocation(message);
  }, []);

  // Attach NIP-5D host whenever standalone fallback preview iframe mounts for a compiled artifact.
  // Keep callback identity stable across form typing so the live MessagePort is never torn down.
  const bindPreviewFrame = useCallback(
    (node: HTMLIFrameElement | null) => {
      hostRef.current?.close();
      hostRef.current = undefined;
      if (!node || !artifact) return;
      const cfg = previewConfigRef.current;
      hostRef.current = attachNappletHost({
        frame: node,
        theme: shellTheme,
        identity: `browser-studio:${workspaceId}`,
        manifestId: artifact.artifactHash,
        servers: cfg.blossomServers,
        localServers: cfg.local ? cfg.blossomServers : [],
        relays: cfg.relays,
        actionRelays: cfg.relays,
        uploadServers: cfg.blossomServers,
        title: cfg.title || 'Browser Studio preview',
        pubkey: accountRef.current?.pubkey ?? null,
        sign: accountRef.current
          ? (key, event) => accountRef.current!.sign(key, event)
          : undefined,
        prompt: setHostPrompt,
        files: () => {},
        declaration: declarationRef.current,
        revoked: (reason) => {
          hostRef.current = undefined;
          setSrcdoc('');
          setPreviewRevocation(revocationMessage(reason, 'creator'));
        },
      });
    },
    [artifact, workspaceId],
  );

  const withBusy = useCallback(async (label: string, fn: (ws: BrowserStudioWorkspace) => Promise<void>) => {
    const ws = workspaceRef.current;
    if (!ws || busyLabel) return;
    setBusyLabel(label);
    setErrorMessage('');
    try {
      await fn(ws);
    } catch (error) {
      setErrorMessage(formatDiagnostic(diagnose(error, label)));
    } finally {
      setBusyLabel('');
    }
  }, [busyLabel]);

  const handleAgentSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const ws = workspaceRef.current;
    if (!ws || agentRunning || !prompt.trim()) return;
    const instruction = prompt.trim();
    setPrompt('');
    setErrorMessage('');
    setAgentRunning(true);
    appendActivity('info', `You: ${instruction}`);
    const controller = new AbortController();
    agentAbortRef.current = controller;

    try {
      const result = await ws.runAgent({
        prompt: instruction,
        llmConfig,
        history,
        signal: controller.signal,
        onEvent: (ev: AgentLoopEvent) => {
          if (ev.type === 'step') {
            setBusyLabel(`Agent step ${ev.step}/${ev.maxSteps}…`);
          } else if (ev.type === 'assistant') {
            appendActivity('assistant', ev.text);
          } else if (ev.type === 'tool_result') {
            appendActivity(
              ev.record.ok ? 'tool' : 'error',
              `${ev.record.name}${ev.record.path ? ` (${ev.record.path})` : ''}: ${ev.record.summary}`,
            );
          } else if (ev.type === 'compiled') {
            appendActivity(
              'compiled',
              `Compiled locally: ${Math.ceil(ev.artifact.bytes / 1024)} KiB (${Math.round(ev.artifact.typecheckMs)}ms TS + ${Math.round(ev.artifact.buildMs)}ms bundle)`,
            );
          } else if (ev.type === 'compile_error') {
            appendActivity('error', `Compile diagnostics:\n${ev.error}`);
          }
        },
      });
      setHistory(result.messages);
      const latestView = await ws.git.view();
      setView(latestView);
      if (selectedPath && latestView.files.includes(selectedPath)) {
        await openFile(ws, selectedPath);
      }
      if (result.lastArtifact) {
        await runCompile(ws);
      }
      if (result.diagnostic) {
        setErrorMessage(formatDiagnostic(result.diagnostic));
      } else {
        setStatusMessage(`Agent finished (${result.status}, ${result.steps} step${result.steps === 1 ? '' : 's'}).`);
      }
    } catch (error) {
      setErrorMessage(formatDiagnostic(diagnose(error, 'run browser agent')));
    } finally {
      agentAbortRef.current = null;
      setAgentRunning(false);
      setBusyLabel('');
    }
  };

  const handleSaveFile = async () => {
    if (!selectedPath) return;
    await withBusy('Saving and compiling…', async (ws) => {
      const next = await ws.git.writeFile(selectedPath, editorText, editorOriginal);
      setView(next);
      setEditorOriginal(editorText);
      await runCompile(ws);
      setStatusMessage(`Saved ${selectedPath} and recompiled locally.`);
    });
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = newFilePath.trim();
    if (!target) return;
    await withBusy('Creating file…', async (ws) => {
      const next = await ws.git.writeFile(target, '');
      setView(next);
      setNewFilePath('');
      await openFile(ws, target);
      setStatusMessage(`Created ${target}.`);
    });
  };

  const handleDeleteFile = async (path: string) => {
    await withBusy('Deleting file…', async (ws) => {
      const next = await ws.git.deleteFile(path);
      setView(next);
      if (selectedPath === path) {
        const fallback = next.files[0] ?? '';
        if (fallback) await openFile(ws, fallback);
        else {
          setSelectedPath('');
          setEditorText('');
          setEditorOriginal('');
        }
      }
      await runCompile(ws);
      setStatusMessage(`Deleted ${path}.`);
    });
  };

  const handleExportBackup = async () => {
    await withBusy('Exporting backup…', async (ws) => {
      const snapshot = await ws.git.export();
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(snapshot)], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `browser-studio-${pubIdentifier || workspaceId}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatusMessage('Exported portable Browser Git backup JSON.');
    });
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, index: number) => {
    let nextIndex = index;
    if (e.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = TABS.length - 1;
    else return;
    e.preventDefault();
    setActiveTab(TABS[nextIndex].id);
    const nextButton = document.getElementById(`${uid}-tab-${TABS[nextIndex].id}`);
    nextButton?.focus();
  };

  const requireSigner = () =>
    resolveBrowserStudioSigner(accountRef.current, {
      beforeConnect: () => setDialog(null),
    });

  const dirtyEditor = editorText !== editorOriginal;

  return (
    <section className="browser-studio" aria-label="Zero-Server Browser Studio">
      <header className="browser-studio-header">
        <div className="browser-studio-title">
          <h1>Browser Studio</h1>
          <span className="browser-studio-badge">Zero-Server · Local IndexedDB</span>
          {view && (
            <span className="browser-studio-badge">
              HEAD {view.head.slice(0, 8)} · {view.files.length} files
            </span>
          )}
        </div>
        <div className="browser-studio-actions">
          <button
            type="button"
            onClick={() => {
              setSettingsError('');
              setDialog('settings');
            }}
          >
            AI Key ({BROWSER_LLM_PRESETS[llmConfig.provider].label.split(' ')[0]})
          </button>
          <button
            type="button"
            disabled={!ready || Boolean(busyLabel)}
            onClick={() => setDialog('remix')}
          >
            Remix / Import
          </button>
          <button
            type="button"
            className="bs-primary"
            disabled={!ready || Boolean(busyLabel)}
            onClick={() =>
              void withBusy('Compiling in browser…', async (ws) => {
                const res = await runCompile(ws);
                if (res.ok) setStatusMessage('Compiled locally in browser.');
              })
            }
          >
            Build &amp; Preview
          </button>
          <button
            type="button"
            disabled={!ready || Boolean(busyLabel)}
            onClick={() => void handleExportBackup()}
          >
            Export backup
          </button>
          <button
            type="button"
            disabled={!ready || Boolean(busyLabel)}
            onClick={() => {
              setPubResultUrl('');
              setDialog('publish');
            }}
          >
            Publish
          </button>
          <button
            type="button"
            disabled={!ready || Boolean(busyLabel)}
            onClick={() => {
              setPropResultSummary('');
              if (view && !propBaseCommit) setPropBaseCommit(view.base);
              setDialog('propose');
            }}
          >
            Propose (NIP-34)
          </button>
        </div>
      </header>

      {(busyLabel || statusMessage || errorMessage) && (
        <div>
          {busyLabel && (
            <div className="browser-studio-row">
              <progress aria-label={busyLabel} />
              <span className="browser-studio-status">{busyLabel}</span>
            </div>
          )}
          {statusMessage && (
            <p className="browser-studio-status" role="status" aria-live="polite">
              {statusMessage}
            </p>
          )}
          {errorMessage && (
            <p className="browser-studio-alert" role="alert">
              {errorMessage}
            </p>
          )}
        </div>
      )}

      <div className="browser-studio-grid">
        {/* Left pane: Agent / Files / Changes tabs */}
        <div className="browser-studio-pane">
          <div className="browser-studio-tablist" role="tablist" aria-label="Workspace panels">
            {TABS.map((tab, index) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`${uid}-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, index)}
                >
                  {tab.label}
                  {tab.id === 'changes' && view?.changes.length ? ` (${view.changes.length})` : ''}
                </button>
              );
            })}
          </div>

          <div
            role="tabpanel"
            aria-labelledby={`${uid}-tab-agent`}
            hidden={activeTab !== 'agent'}
          >
            <div className="browser-studio-panel-body">
              <p className="browser-studio-hint">
                Your API key stays strictly in this browser ({llmConfig.storageMode}) and connects
                directly to your chosen provider. Nothing is sent to napplet.soy servers.
              </p>
              <form
                aria-label="Agent prompt"
                onSubmit={(e) => void handleAgentSubmit(e)}
              >
                <div className="browser-studio-field">
                  <label htmlFor={`${uid}-prompt`}>Ask the browser coding agent</label>
                  <textarea
                    id={`${uid}-prompt`}
                    name="prompt"
                    rows={4}
                    value={prompt}
                    disabled={!ready || agentRunning}
                    onChange={(e) => setPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleAgentSubmit();
                      }
                    }}
                    placeholder="Describe what to build or change in this napplet (Cmd/Ctrl+Enter to run)…"
                  />
                </div>
                <div className="browser-studio-row">
                  <button
                    type="submit"
                    className="bs-primary"
                    disabled={!ready || agentRunning || !prompt.trim()}
                  >
                    Run agent
                  </button>
                  {agentRunning && (
                    <button
                      type="button"
                      className="bs-danger"
                      onClick={() => agentAbortRef.current?.abort()}
                    >
                      Stop
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={agentRunning || (!history.length && !activity.length)}
                    onClick={() => {
                      setHistory([]);
                      setActivity([]);
                    }}
                  >
                    Clear thread
                  </button>
                </div>
              </form>
              <ul className="browser-studio-log" aria-label="Agent activity">
                {activity.length === 0 ? (
                  <li>Ready. Configure your BYOK key or edit files directly.</li>
                ) : (
                  activity.map((item) => (
                    <li key={item.id} data-kind={item.kind}>
                      {item.text}
                    </li>
                  ))
                )}
              </ul>
            </div>
          </div>

          <div
            role="tabpanel"
            aria-labelledby={`${uid}-tab-files`}
            hidden={activeTab !== 'files'}
          >
            <div className="browser-studio-panel-body">
              <form className="browser-studio-row" onSubmit={(e) => void handleCreateFile(e)}>
                <label htmlFor={`${uid}-new-file`}>New file</label>
                <input
                  id={`${uid}-new-file`}
                  name="newFile"
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  placeholder="src/helpers.ts"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button type="submit" disabled={!ready || !newFilePath.trim()}>
                  Create
                </button>
              </form>

              <ul className="browser-studio-filelist" aria-label="Workspace files">
                {(view?.files ?? []).map((path) => (
                  <li key={path} className="browser-studio-row">
                    <button
                      type="button"
                      className={selectedPath === path ? 'bs-primary' : undefined}
                      disabled={dirtyEditor && selectedPath !== path}
                      onClick={() => {
                        const ws = workspaceRef.current;
                        if (ws) void openFile(ws, path);
                      }}
                    >
                      {path}
                    </button>
                  </li>
                ))}
              </ul>

              {selectedPath && (
                <div className="browser-studio-field">
                  <label htmlFor={`${uid}-editor`}>Editing {selectedPath}</label>
                  <textarea
                    id={`${uid}-editor`}
                    className="bs-code"
                    value={editorText}
                    onChange={(e) => setEditorText(e.target.value)}
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="none"
                  />
                  <div className="browser-studio-row">
                    <button
                      type="button"
                      className="bs-primary"
                      disabled={!dirtyEditor || Boolean(busyLabel)}
                      onClick={() => void handleSaveFile()}
                    >
                      Save &amp; Compile
                    </button>
                    <button
                      type="button"
                      className="bs-danger"
                      disabled={Boolean(busyLabel) || selectedPath === 'index.html'}
                      onClick={() => void handleDeleteFile(selectedPath)}
                    >
                      Delete {selectedPath}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div
            role="tabpanel"
            aria-labelledby={`${uid}-tab-changes`}
            hidden={activeTab !== 'changes'}
          >
            <div className="browser-studio-panel-body">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void withBusy('Creating checkpoint…', async (ws) => {
                    const next = await ws.checkpoint(checkpointMessage);
                    setView(next);
                    setActiveDiff(null);
                    setStatusMessage(`Saved checkpoint ${next.head.slice(0, 8)}.`);
                  });
                }}
              >
                <div className="browser-studio-field">
                  <label htmlFor={`${uid}-checkpoint`}>Checkpoint message</label>
                  <input
                    id={`${uid}-checkpoint`}
                    name="checkpoint"
                    maxLength={200}
                    required
                    value={checkpointMessage}
                    onChange={(e) => setCheckpointMessage(e.target.value)}
                  />
                </div>
                <div className="browser-studio-row">
                  <button
                    type="submit"
                    className="bs-primary"
                    disabled={!view?.changes.length || Boolean(busyLabel)}
                  >
                    Create local checkpoint ({view?.changes.length ?? 0} changed)
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyLabel)}
                    onClick={() =>
                      void withBusy('Resetting starter…', async (ws) => {
                        const next = await ws.seedStarter({ title: 'My Napplet', force: true });
                        setView(next);
                        setActiveDiff(null);
                        await refreshMetadata(ws);
                        await openFile(ws, 'src/main.ts');
                        await runCompile(ws);
                        setStatusMessage('Created a fresh starter workspace.');
                      })
                    }
                  >
                    New starter
                  </button>
                </div>
              </form>

              {view?.changes.length ? (
                <ul className="browser-studio-filelist" aria-label="Changed files">
                  {view.changes.map((c) => (
                    <li key={c.path}>
                      <button
                        type="button"
                        onClick={() =>
                          void withBusy('Loading diff…', async (ws) => {
                            setActiveDiff(await ws.git.diff(c.path));
                          })
                        }
                      >
                        {c.status} · {c.path}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="browser-studio-hint">Working tree clean.</p>
              )}

              {activeDiff && (
                <div>
                  <p className="browser-studio-hint">Diff for {activeDiff.path}</p>
                  <div className="browser-studio-diff">
                    <pre>{activeDiff.before || '(absent)'}</pre>
                    <pre>{activeDiff.after || '(deleted)'}</pre>
                  </div>
                </div>
              )}

              <details>
                <summary>Local Git history ({view?.log.length ?? 0})</summary>
                <ul className="browser-studio-log">
                  {(view?.log ?? []).map((entry) => (
                    <li key={entry.oid}>
                      <code>{entry.oid.slice(0, 8)}</code> {entry.message}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          </div>
        </div>

        {/* Right pane: Direct NIP-5D Sandbox Preview */}
        <div className="browser-studio-pane">
          <div className="browser-studio-preview-bar">
            <span>
              NIP-5D Sandbox Preview
              {artifact
                ? ` · ${Math.ceil(artifact.bytes / 1024)} KiB · ${Math.round(artifact.typecheckMs)}ms TS / ${Math.round(artifact.buildMs)}ms bundle`
                : ''}
            </span>
            <button
              type="button"
              disabled={!artifact}
              onClick={handleReloadPreview}
            >
              Reload preview
            </button>
          </div>
          <div className="browser-studio-preview-stage">
            {Preview ? (
              <Preview
                srcdoc={srcdoc}
                artifact={artifact}
                title={pubTitle || 'Browser Studio preview'}
                workspaceId={workspaceId}
                declaration={declaration}
                previewKey={previewKey}
                compileError={compileError}
                revocation={previewRevocation}
                relays={effectiveRelays}
                blossomServers={effectiveBlossomServers}
                local={defaults?.local}
                onReload={handleReloadPreview}
                onRevoked={handlePreviewRevoked}
              />
            ) : (
              <>
                {srcdoc ? (
                  <iframe
                    key={previewKey}
                    ref={bindPreviewFrame}
                    className="browser-studio-frame"
                    title="Browser Studio live napplet preview"
                    sandbox={PLAYER_SANDBOX}
                    allow={PLAYER_ALLOW}
                    referrerPolicy="no-referrer"
                    srcDoc={srcdoc}
                  />
                ) : (
                  <div className="browser-studio-panel-body">
                    <p className="browser-studio-hint">
                      {previewRevocation || 'Compile the project to launch the sandboxed NIP-5D preview.'}
                    </p>
                  </div>
                )}
                {hostPrompt && (
                  <div className="browser-studio-panel-body" role="status">
                    <p className="browser-studio-status">Preview request: {hostPrompt.value}</p>
                    <div className="browser-studio-row">
                      <button
                        type="button"
                        className="bs-primary"
                        onClick={() => {
                          hostPrompt.answer(true);
                          setHostPrompt(null);
                        }}
                      >
                        Allow
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          hostPrompt.answer(false);
                          setHostPrompt(null);
                        }}
                      >
                        Decline
                      </button>
                    </div>
                  </div>
                )}
                {compileError && (
                  <p className="browser-studio-alert" role="alert">
                    {compileError}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* AI Provider & Key Settings Dialog */}
      <dialog
        ref={settingsDialogRef}
        className="browser-studio-dialog"
        aria-labelledby={`${uid}-settings-title`}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <h1 id={`${uid}-settings-title`}>Browser AI Settings (BYOK)</h1>
        <p className="browser-studio-hint">
          Keys stay in this browser and talk directly to your selected provider. Keys are never sent
          to napplet.soy servers.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSettingsError('');
            try {
              const endpoint = validateLlmEndpoint(llmConfig.endpoint, llmConfig.provider);
              const saved = keyStore.save({ ...llmConfig, endpoint });
              setLlmConfig(saved);
              setStatusMessage(
                `Saved ${BROWSER_LLM_PRESETS[saved.provider].label} settings locally (${saved.storageMode}).`,
              );
              setDialog(null);
            } catch (error) {
              setSettingsError(formatDiagnostic(diagnose(error, 'save browser AI settings')));
            }
          }}
        >
          {settingsError && (
            <p className="browser-studio-alert" role="alert">
              {settingsError}
            </p>
          )}
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-provider`}>Provider</label>
            <select
              id={`${uid}-provider`}
              name="provider"
              autoFocus
              value={llmConfig.provider}
              onChange={(e) => {
                const provider = e.target.value as BrowserLlmProviderId;
                const preset = BROWSER_LLM_PRESETS[provider];
                setLlmConfig((prev) => ({
                  ...prev,
                  provider,
                  endpoint: preset.defaultEndpoint,
                  model: preset.defaultModel,
                }));
              }}
            >
              {Object.values(BROWSER_LLM_PRESETS).map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
            <p className="browser-studio-hint">{BROWSER_LLM_PRESETS[llmConfig.provider].note}</p>
          </div>

          <div className="browser-studio-field">
            <label htmlFor={`${uid}-endpoint`}>Endpoint URL</label>
            <input
              id={`${uid}-endpoint`}
              name="endpoint"
              type="url"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={llmConfig.endpoint}
              onChange={(e) => setLlmConfig((p) => ({ ...p, endpoint: e.target.value }))}
            />
          </div>

          <div className="browser-studio-field">
            <label htmlFor={`${uid}-model`}>Model</label>
            <input
              id={`${uid}-model`}
              name="model"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={llmConfig.model}
              onChange={(e) => setLlmConfig((p) => ({ ...p, model: e.target.value }))}
            />
          </div>

          <div className="browser-studio-field">
            <label htmlFor={`${uid}-apikey`}>API Key</label>
            <div className="browser-studio-row">
              <input
                id={`${uid}-apikey`}
                name="apiKey"
                type={showApiKey ? 'text' : 'password'}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={llmConfig.apiKey}
                onChange={(e) => setLlmConfig((p) => ({ ...p, apiKey: e.target.value }))}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                aria-pressed={showApiKey}
                onClick={() => setShowApiKey((v) => !v)}
              >
                {showApiKey ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          <div className="browser-studio-checkbox">
            <input
              id={`${uid}-persist-key`}
              type="checkbox"
              checked={llmConfig.storageMode === 'localStorage'}
              onChange={(e) =>
                setLlmConfig((p) => ({
                  ...p,
                  storageMode: e.target.checked ? 'localStorage' : 'memory',
                }))
              }
            />
            <label htmlFor={`${uid}-persist-key`}>
              Remember key in browser localStorage on this device (unchecked = memory only)
            </label>
          </div>

          <div className="browser-studio-row">
            <button type="submit" className="bs-primary">
              Save settings
            </button>
            <button
              type="button"
              className="bs-danger"
              onClick={() => {
                setLlmConfig(keyStore.clear());
                setStatusMessage('Cleared browser LLM API key.');
              }}
            >
              Clear key
            </button>
            <button type="button" onClick={() => setDialog(null)}>
              Close
            </button>
          </div>
        </form>
      </dialog>

      {/* Remix / Import Dialog */}
      <dialog
        ref={remixDialogRef}
        className="browser-studio-dialog"
        aria-labelledby={`${uid}-remix-title`}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <h1 id={`${uid}-remix-title`}>Remix or Import Workspace</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void withBusy('Cloning GRASP repository…', async (ws) => {
              const next = await ws.cloneRemix(remixGitUrl.trim(), remixCommit.trim());
              setView(next);
              setPropBaseCommit(next.head);
              await refreshMetadata(ws);
              if (next.files.includes('src/main.ts')) await openFile(ws, 'src/main.ts');
              await runCompile(ws);
              setDialog(null);
              setStatusMessage(`Cloned commit ${next.head.slice(0, 8)} into browser IndexedDB.`);
            });
          }}
        >
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-remix-url`}>CORS-enabled GRASP clone URL (.git)</label>
            <input
              id={`${uid}-remix-url`}
              type="url"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={remixGitUrl}
              onChange={(e) => setRemixGitUrl(e.target.value)}
              placeholder="https://git.napplet.soy/npub1.../my-app.git"
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-remix-commit`}>Exact SHA-1 commit</label>
            <input
              id={`${uid}-remix-commit`}
              required
              pattern="[a-f0-9]{40}"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={remixCommit}
              onChange={(e) => setRemixCommit(e.target.value)}
            />
          </div>
          <button type="submit" className="bs-primary" disabled={Boolean(busyLabel)}>
            Clone GRASP repository
          </button>
        </form>

        <hr />

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void withBusy('Importing HTML from Blossom…', async (ws) => {
              const imported = await ws.importBlossomHtml({
                hash: blossomHash.trim(),
                servers: [blossomImportServer.trim()],
                local: defaults?.local ? [blossomImportServer.trim()] : [],
                force: true,
              });
              setView(imported.view);
              await refreshMetadata(ws);
              await openFile(ws, 'src/main.ts');
              await runCompile(ws);
              setDialog(null);
              setStatusMessage(`Imported verified Blossom HTML (${imported.artifactHash.slice(0, 8)}).`);
            });
          }}
        >
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-blossom-hash`}>Import standalone HTML from Blossom (SHA-256)</label>
            <input
              id={`${uid}-blossom-hash`}
              required
              pattern="[a-f0-9]{64}"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={blossomHash}
              onChange={(e) => setBlossomHash(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-blossom-origin`}>Blossom server origin</label>
            <input
              id={`${uid}-blossom-origin`}
              type="url"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={blossomImportServer}
              onChange={(e) => {
                importBlossomEditedRef.current = true;
                setBlossomImportServer(e.target.value);
              }}
            />
          </div>
          <button type="submit" disabled={Boolean(busyLabel)}>
            Import Blossom HTML
          </button>
        </form>

        <hr />

        <div className="browser-studio-field">
          <label htmlFor={`${uid}-restore-backup`}>Restore backup JSON or local HTML file</label>
          <input
            id={`${uid}-restore-backup`}
            type="file"
            accept="application/json,text/html,.json,.html"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              void withBusy('Importing file…', async (ws) => {
                const content = await file.text();
                const next = file.name.endsWith('.json')
                  ? await ws.git.import(JSON.parse(content) as GitSnapshot)
                  : await ws.importHtml(content, {
                      title: file.name.replace(/\.html?$/i, ''),
                      force: true,
                    });
                setView(next);
                await refreshMetadata(ws);
                if (next.files.includes('src/main.ts')) await openFile(ws, 'src/main.ts');
                await runCompile(ws);
                setDialog(null);
                setStatusMessage(`Imported ${file.name}.`);
              });
            }}
          />
        </div>

        <div className="browser-studio-row">
          <button type="button" onClick={() => setDialog(null)}>
            Close
          </button>
        </div>
      </dialog>

      {/* Publish Dialog */}
      <dialog
        ref={publishDialogRef}
        className="browser-studio-dialog"
        aria-labelledby={`${uid}-publish-title`}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <h1 id={`${uid}-publish-title`}>Publish Napplet Directly from Browser</h1>
        <div className="browser-studio-row">
          <p className="browser-studio-hint">
            {account?.pubkey
              ? `Signing with connected Nostr account ${account.pubkey.slice(0, 8)}…${account.pubkey.slice(-6)}.`
              : 'Guest mode: editing, compiling, and previewing work without signing in. Connect your Nostr account when ready to publish.'}
          </p>
          {account && !account.pubkey && (
            <button
              type="button"
              onClick={() => {
                setDialog(null);
                void account.connect();
              }}
            >
              Connect Nostr account
            </button>
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void withBusy('Publishing napplet…', async (ws) => {
              const signer = await requireSigner();
              const primaryRelay = pubRelay.trim();
              const published = await ws.publish({
                metadata: {
                  title: pubTitle,
                  identifier: pubIdentifier,
                  description: pubDescription,
                  topics: pubTopics
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean),
                },
                targets: {
                  relay: primaryRelay,
                  blossom: pubBlossom.trim(),
                  grasp: pubIncludeSource ? pubGrasp.trim() : undefined,
                  site: defaults?.site ?? 'https://napplet.soy',
                  mirrors: effectiveRelays.filter((r) => r !== primaryRelay),
                },
                signer,
                publishSource: pubIncludeSource,
                local: defaults?.local,
                onProgress: (_stage, detail) => setBusyLabel(detail),
              });
              setPubResultUrl(published.url);
              setStatusMessage(`Published ${published.naddr} (${published.artifactHash.slice(0, 8)}).`);
            });
          }}
        >
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-title`}>Title</label>
            <input
              id={`${uid}-pub-title`}
              required
              maxLength={160}
              value={pubTitle}
              onChange={(e) => setPubTitle(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-id`}>Identifier (d-tag, 1–13 lowercase chars)</label>
            <input
              id={`${uid}-pub-id`}
              required
              pattern="[a-z0-9][a-z0-9-]{0,11}[a-z0-9]|[a-z0-9]"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={pubIdentifier}
              onChange={(e) => setPubIdentifier(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-desc`}>Description</label>
            <textarea
              id={`${uid}-pub-desc`}
              required
              maxLength={1000}
              rows={3}
              value={pubDescription}
              onChange={(e) => setPubDescription(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-topics`}>Topics (comma separated)</label>
            <input
              id={`${uid}-pub-topics`}
              value={pubTopics}
              onChange={(e) => setPubTopics(e.target.value)}
              placeholder="game, puzzle"
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-relay`}>Primary relay</label>
            <input
              id={`${uid}-pub-relay`}
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={pubRelay}
              onChange={(e) => {
                relayEditedRef.current = true;
                setPubRelay(e.target.value);
              }}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-pub-blossom`}>Blossom server</label>
            <input
              id={`${uid}-pub-blossom`}
              type="url"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={pubBlossom}
              onChange={(e) => {
                blossomEditedRef.current = true;
                setPubBlossom(e.target.value);
              }}
            />
          </div>
          <div className="browser-studio-checkbox">
            <input
              id={`${uid}-pub-source`}
              type="checkbox"
              checked={pubIncludeSource}
              onChange={(e) => setPubIncludeSource(e.target.checked)}
            />
            <label htmlFor={`${uid}-pub-source`}>Also push open-source Git history to GRASP</label>
          </div>
          {pubIncludeSource && (
            <div className="browser-studio-field">
              <label htmlFor={`${uid}-pub-grasp`}>GRASP server origin</label>
              <input
                id={`${uid}-pub-grasp`}
                type="url"
                required
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={pubGrasp}
                onChange={(e) => {
                  graspEditedRef.current = true;
                  setPubGrasp(e.target.value);
                }}
              />
            </div>
          )}
          {pubResultUrl && (
            <p role="status">
              Published:{' '}
              <a href={pubResultUrl} target="_blank" rel="noreferrer">
                {pubResultUrl}
              </a>
            </p>
          )}
          <div className="browser-studio-row">
            <button type="submit" className="bs-primary" disabled={Boolean(busyLabel)}>
              Sign &amp; Publish
            </button>
            <button type="button" onClick={() => setDialog(null)}>
              Close
            </button>
          </div>
        </form>
      </dialog>

      {/* NIP-34 Forkless Proposal Dialog */}
      <dialog
        ref={proposeDialogRef}
        className="browser-studio-dialog"
        aria-labelledby={`${uid}-propose-title`}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <h1 id={`${uid}-propose-title`}>Submit Forkless NIP-34 Proposal</h1>
        <p className="browser-studio-hint">
          Signs kind 1618/1619 and pushes your committed checkpoint directly to upstream{' '}
          <code>refs/nostr/&lt;event-id&gt;</code> over CORS smart-HTTP.
        </p>
        <div className="browser-studio-row">
          <p className="browser-studio-hint">
            {account?.pubkey
              ? `Signing with connected Nostr account ${account.pubkey.slice(0, 8)}…${account.pubkey.slice(-6)}.`
              : 'Guest mode: connect your Nostr account when ready to sign a NIP-34 proposal.'}
          </p>
          {account && !account.pubkey && (
            <button
              type="button"
              onClick={() => {
                setDialog(null);
                void account.connect();
              }}
            >
              Connect Nostr account
            </button>
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void withBusy('Submitting NIP-34 proposal…', async (ws) => {
              const signer = await requireSigner();
              const proposed = await ws.propose({
                repository: propRepo.trim(),
                description: propDescription,
                baseCommit: propBaseCommit.trim(),
                branchName: propBranch.trim(),
                signer,
                attachPreview: propAttachPreview
                  ? { blossomOrigin: pubBlossom.trim(), title: pubTitle }
                  : undefined,
                local: defaults?.local,
                onProgress: (_stage, detail) => setBusyLabel(detail),
              });
              setPropResultSummary(
                `Submitted proposal ${proposed.proposalId.slice(0, 12)}… (${proposed.remoteRef})`,
              );
              setStatusMessage(`Submitted NIP-34 proposal ${proposed.proposalId.slice(0, 12)}…`);
            });
          }}
        >
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-prop-repo`}>Upstream NIP-34 repository (naddr1… / 30617:… / nostr://…)</label>
            <input
              id={`${uid}-prop-repo`}
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={propRepo}
              onChange={(e) => setPropRepo(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-prop-base`}>Upstream base commit (SHA-1)</label>
            <input
              id={`${uid}-prop-base`}
              required
              pattern="[a-f0-9]{40}"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={propBaseCommit}
              onChange={(e) => setPropBaseCommit(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-prop-branch`}>Branch label</label>
            <input
              id={`${uid}-prop-branch`}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={propBranch}
              onChange={(e) => setPropBranch(e.target.value)}
            />
          </div>
          <div className="browser-studio-field">
            <label htmlFor={`${uid}-prop-desc`}>Proposal description</label>
            <textarea
              id={`${uid}-prop-desc`}
              required
              maxLength={8000}
              rows={4}
              value={propDescription}
              onChange={(e) => setPropDescription(e.target.value)}
            />
          </div>
          <div className="browser-studio-checkbox">
            <input
              id={`${uid}-prop-preview`}
              type="checkbox"
              checked={propAttachPreview}
              onChange={(e) => setPropAttachPreview(e.target.checked)}
            />
            <label htmlFor={`${uid}-prop-preview`}>Attach playable Blossom preview (soy-preview)</label>
          </div>
          {propResultSummary && <p role="status">{propResultSummary}</p>}
          <div className="browser-studio-row">
            <button type="submit" className="bs-primary" disabled={Boolean(busyLabel)}>
              Sign &amp; Push Proposal
            </button>
            <button type="button" onClick={() => setDialog(null)}>
              Close
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}

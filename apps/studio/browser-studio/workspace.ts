import type { Repository } from '../../../packages/collaboration/src/protocol';
import { BrowserGitClient } from '../browser-git-client';
import {
  gitDigest,
  type GitDiff,
  type GitEditResult,
  type GitProposalPushResult,
  type GitSnapshot,
  type GitView,
} from '../browser-git-contract';
import type { BrowserGit } from '../browser-git-engine';
import {
  runBrowserAgentLoop,
  type AgentLoopEvent,
  type AgentLoopResult,
  type AgentWorkspace,
} from './agent-loop';
import {
  BrowserStudioCompiler,
  buildPreviewSrcdoc,
  type BrowserCompiledArtifact,
  type BrowserWorkspaceFiles,
} from './compiler';
import {
  createBrowserLlmClient,
  type BrowserLlmConfig,
  type LlmClient,
  type LlmMessage,
} from './llm-providers';
import { proposeFromBrowser, type BrowserProposalResult } from './propose';
import {
  publishFromBrowser,
  type BrowserPublishMetadata,
  type BrowserPublishResult,
  type BrowserPublishTargets,
  type BrowserRelayClient,
  type BrowserSigner,
} from './publish';
import {
  createHtmlImportFiles,
  createStarterProjectFiles,
  importBlossomHtmlFiles,
  slugifyIdentifier,
  type StarterOptions,
} from './starter';

export type BrowserGitPort = BrowserWorkspaceFiles & {
  view(): Promise<GitView>;
  seed(
    files: Record<string, string>,
    options?: { message?: string; force?: boolean },
  ): Promise<GitView>;
  clone(url: string, commit: string): Promise<GitView>;
  import(snapshot: GitSnapshot): Promise<GitView>;
  export(): Promise<GitSnapshot>;
  listFiles(prefix?: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string, expected?: string): Promise<GitView>;
  editFile(
    path: string,
    oldText: string,
    newText: string,
    options?: { replaceAll?: boolean },
  ): Promise<GitEditResult>;
  deleteFile(path: string): Promise<GitView>;
  diff(path: string): Promise<GitDiff>;
  commit(message: string, expected: string): Promise<GitView>;
  push(url: string, expected: string): Promise<string>;
  pushProposalRef(
    url: string,
    eventId: string,
    expectedCommit?: string,
  ): Promise<GitProposalPushResult>;
  mergeBase(oidA: string, oidB: string): Promise<string | null>;
  rootCommit(): Promise<string>;
  dispose?: () => void;
};

/** Wrap the IndexedDB-backed `browser-git.worker.ts` client into a typed `BrowserGitPort`. */
export async function createWorkerGitPort(
  workspaceId: string,
  onProgress?: (text: string) => void,
): Promise<BrowserGitPort> {
  const scope = await gitDigest(`browser-studio:${workspaceId}`);
  const client = new BrowserGitClient(scope, onProgress);
  return {
    view: () => client.call<GitView>({ type: 'status' }),
    seed: (files, options) =>
      client.call<GitView>({
        type: 'seed',
        files,
        message: options?.message,
        force: options?.force,
      }),
    clone: (url, commit) => client.call<GitView>({ type: 'clone', url, commit }),
    import: (snapshot) => client.call<GitView>({ type: 'import', snapshot }),
    export: () => client.call<GitSnapshot>({ type: 'export' }),
    listFiles: (prefix) => client.call<string[]>({ type: 'list', prefix }),
    readFile: (path) => client.call<string>({ type: 'read', path }),
    readAllFiles: () => client.call<Record<string, string>>({ type: 'readAll' }),
    writeFile: (path, text, expected) =>
      client.call<GitView>({ type: 'writeFile', path, text, expected }),
    editFile: (path, oldText, newText, options) =>
      client.call<GitEditResult>({
        type: 'editFile',
        path,
        oldText,
        newText,
        replaceAll: options?.replaceAll,
      }),
    deleteFile: (path) => client.call<GitView>({ type: 'deleteFile', path }),
    diff: (path) => client.call<GitDiff>({ type: 'diff', path }),
    commit: (message, expected) => client.call<GitView>({ type: 'commit', message, expected }),
    push: (url, expected) => client.call<string>({ type: 'push', url, expected }),
    pushProposalRef: (url, eventId, expectedCommit) =>
      client.call<GitProposalPushResult>({ type: 'pushProposal', url, eventId, expectedCommit }),
    mergeBase: (oidA, oidB) => client.call<string | null>({ type: 'mergeBase', oidA, oidB }),
    rootCommit: () => client.call<string>({ type: 'rootCommit' }),
    dispose: () => client.dispose(),
  };
}

/**
 * True Zero-Server Browser Studio workspace controller.
 * Owns local IndexedDB Git state, in-browser TypeScript + esbuild-wasm compilation,
 * BYOK agent execution, and direct browser publication / NIP-34 proposals.
 */
export class BrowserStudioWorkspace {
  readonly compiler: BrowserStudioCompiler;
  private lastArtifact?: BrowserCompiledArtifact;

  constructor(
    readonly git: BrowserGitPort | BrowserGit,
    options: { directCompiler?: boolean; compiler?: BrowserStudioCompiler } = {},
  ) {
    this.compiler =
      options.compiler ?? new BrowserStudioCompiler({ direct: options.directCompiler });
  }

  get artifact(): BrowserCompiledArtifact | undefined {
    return this.lastArtifact;
  }

  async openOrSeedStarter(options?: StarterOptions): Promise<{ view: GitView; seeded: boolean }> {
    try {
      const view = await this.git.view();
      return { view, seeded: false };
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('Create a browser copy')) {
        throw error;
      }
      const view = await this.seedStarter(options);
      return { view, seeded: true };
    }
  }

  async seedStarter(options: StarterOptions & { force?: boolean } = {}): Promise<GitView> {
    const files = createStarterProjectFiles(options);
    return this.git.seed(files, {
      message: `Initialize ${options.title?.trim() || 'starter'} in Browser Studio`,
      force: options.force,
    });
  }

  async cloneRemix(url: string, commit: string): Promise<GitView> {
    return this.git.clone(url, commit);
  }

  async importHtml(
    rawHtml: string,
    options: StarterOptions & { force?: boolean } = {},
  ): Promise<GitView> {
    const files = createHtmlImportFiles(rawHtml, options);
    return this.git.seed(files, {
      message: `Import ${options.title?.trim() || 'HTML napplet'} in Browser Studio`,
      force: options.force,
    });
  }

  async importBlossomHtml(input: {
    hash: string;
    servers: string[];
    title?: string;
    description?: string;
    identifier?: string;
    local?: string[];
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<{ view: GitView; artifactHash: string; bytes: number }> {
    const imported = await importBlossomHtmlFiles(input);
    const view = await this.git.seed(imported.files, {
      message: `Import Blossom ${imported.artifactHash.slice(0, 8)} in Browser Studio`,
      force: input.force,
    });
    return { view, artifactHash: imported.artifactHash, bytes: imported.bytes };
  }

  async checkpoint(message: string): Promise<GitView> {
    const current = await this.git.view();
    return this.git.commit(message, current.head);
  }

  async compile(
    signal?: AbortSignal,
    prelude?: string | ((verifiedHtml: string) => string),
  ): Promise<
    | { ok: true; artifact: BrowserCompiledArtifact; srcdoc: string }
    | { ok: false; error: string }
  > {
    const compiled = await this.compiler.compile(this.git, signal);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    this.lastArtifact = compiled.artifact;
    const { srcdoc } = await buildPreviewSrcdoc(compiled.artifact.html, prelude);
    return { ok: true, artifact: compiled.artifact, srcdoc };
  }

  async readProjectMetadata(): Promise<BrowserPublishMetadata> {
    try {
      const raw = await this.git.readFile('napplet.json');
      const parsed = JSON.parse(raw) as Partial<{
        name: string;
        title: string;
        description: string;
        identifier: string;
        topics: string[];
        requires: string[];
        optionalDomains: string[];
        remix: { revision?: string };
      }>;
      const title = (parsed.title ?? parsed.name ?? 'My Napplet').trim() || 'My Napplet';
      const identifier = slugifyIdentifier(parsed.identifier ?? parsed.name ?? title);
      return {
        identifier,
        title,
        description:
          (parsed.description ?? 'Created in Zero-Server Browser Studio.').trim() ||
          'Created in Zero-Server Browser Studio.',
        topics: Array.isArray(parsed.topics) ? parsed.topics.filter((t) => typeof t === 'string') : [],
        requires: Array.isArray(parsed.requires)
          ? parsed.requires.filter((r) => typeof r === 'string')
          : [],
        optionalDomains: Array.isArray(parsed.optionalDomains)
          ? parsed.optionalDomains.filter((o) => typeof o === 'string')
          : [],
        ...(parsed.remix?.revision ? { remix: { revision: parsed.remix.revision } } : {}),
      };
    } catch {
      return {
        identifier: 'my-napplet',
        title: 'My Napplet',
        description: 'Created in Zero-Server Browser Studio.',
        topics: [],
        requires: [],
        optionalDomains: [],
      };
    }
  }

  agentWorkspace(): AgentWorkspace {
    return {
      listFiles: (prefix) => this.git.listFiles(prefix),
      readFile: (path) => this.git.readFile(path),
      writeFile: (path, content) => this.git.writeFile(path, content),
      editFile: (path, oldText, newText, options) =>
        this.git.editFile(path, oldText, newText, options),
      deleteFile: (path) => this.git.deleteFile(path),
      compile: async (signal) => {
        const compiled = await this.compiler.compile(this.git, signal);
        if (compiled.ok) {
          this.lastArtifact = compiled.artifact;
          return { ok: true, artifact: compiled.artifact };
        }
        return { ok: false, error: compiled.error };
      },
    };
  }

  async runAgent(input: {
    prompt: string;
    llmConfig?: BrowserLlmConfig;
    client?: LlmClient;
    history?: LlmMessage[];
    maxSteps?: number;
    signal?: AbortSignal;
    onEvent?: (event: AgentLoopEvent) => void;
  }): Promise<AgentLoopResult> {
    const client =
      input.client ??
      createBrowserLlmClient(
        input.llmConfig ?? {
          provider: 'openrouter',
          endpoint: 'https://openrouter.ai/api/v1',
          model: 'anthropic/claude-sonnet-4',
          apiKey: '',
          storageMode: 'memory',
        },
      );
    return runBrowserAgentLoop({
      prompt: input.prompt,
      client,
      workspace: this.agentWorkspace(),
      history: input.history,
      maxSteps: input.maxSteps,
      secretToRedact: input.llmConfig?.apiKey,
      signal: input.signal,
      onEvent: input.onEvent,
    });
  }

  async publish(input: {
    metadata: BrowserPublishMetadata;
    targets: BrowserPublishTargets;
    signer: BrowserSigner;
    publishSource?: boolean;
    local?: boolean;
    signal?: AbortSignal;
    client?: BrowserRelayClient;
    fetcher?: typeof fetch;
    onProgress?: (stage: string, detail: string) => void;
  }): Promise<BrowserPublishResult> {
    const compiled = await this.compiler.compile(this.git, input.signal);
    if (!compiled.ok) {
      throw new Error(`Fix build errors before publishing:\n${compiled.error}`);
    }
    this.lastArtifact = compiled.artifact;
    return publishFromBrowser({
      html: compiled.artifact.html,
      metadata: input.metadata,
      targets: input.targets,
      signer: input.signer,
      git: this.git,
      publishSource: input.publishSource,
      local: input.local,
      signal: input.signal,
      client: input.client,
      fetcher: input.fetcher,
      onProgress: input.onProgress,
    });
  }

  async propose(input: {
    repository: Repository | string;
    description: string;
    baseCommit: string;
    branchName?: string;
    existingProposal?: { rootId: string; rootPubkey: string };
    signer: BrowserSigner;
    attachPreview?: { blossomOrigin: string; title: string; requires?: string[] };
    local?: boolean;
    signal?: AbortSignal;
    client?: BrowserRelayClient;
    fetcher?: typeof fetch;
    onProgress?: (stage: string, detail: string) => void;
  }): Promise<BrowserProposalResult> {
    let preview:
      | { html: string; blossomOrigin: string; title: string; requires?: string[] }
      | undefined;
    if (input.attachPreview) {
      const compiled = await this.compiler.compile(this.git, input.signal);
      if (!compiled.ok) {
        throw new Error(`Fix build errors before attaching a playable preview:\n${compiled.error}`);
      }
      this.lastArtifact = compiled.artifact;
      preview = { ...input.attachPreview, html: compiled.artifact.html };
    }
    return proposeFromBrowser({
      repository: input.repository,
      description: input.description,
      baseCommit: input.baseCommit,
      branchName: input.branchName,
      existingProposal: input.existingProposal,
      git: this.git,
      signer: input.signer,
      preview,
      local: input.local,
      signal: input.signal,
      client: input.client,
      fetcher: input.fetcher,
      onProgress: input.onProgress,
    });
  }

  dispose() {
    this.compiler.dispose();
    if ('dispose' in this.git && typeof this.git.dispose === 'function') {
      this.git.dispose();
    }
  }
}

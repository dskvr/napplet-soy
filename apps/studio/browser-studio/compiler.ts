import { DiagnosticError } from '../../../packages/diagnostics/src';
import { sha256 } from '../../../packages/protocol/src/artifact';
import { verifiedDocument } from '../../../packages/runtime/src';
import {
  browserBuildLimits as limits,
  type BrowserBuildInput,
  type BrowserBuildJob,
  type BrowserBuildResult,
} from '../browser-build-contract';
import { browserBuildDelta } from '../browser-build-cache';
import { BrowserBuildRunner } from '../browser-build-runner';
import { gitPath, toBase64 } from '../browser-git-contract';
import { browserVirtualSdkFiles } from './virtual-sdk';

export type BrowserWorkspaceFiles = {
  readAllFiles(): Promise<Record<string, string>>;
  readBytes?(path: string): Promise<Uint8Array>;
};

const compilerProfileError = (detail: string) =>
  new DiagnosticError('BROWSER_STUDIO_BUILD_PROFILE', detail, {
    operation: 'prepare browser build',
    recovery:
      'Keep your project in the standard frontend TypeScript/HTML layout (index.html + src/*) without a public/ folder.',
  });

const ALLOWED_TEXT_EXT = /\.(?:[cm]?js|ts|tsx|jsx|css|json|html)$/i;
const ROOT_ALLOWED = new Set([
  'index.html',
  'napplet.json',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'config.schema.json',
  'soy-assets.js',
  'soy-assets.d.ts',
  'napplet.assets.json',
]);

let cachedLibs: Readonly<Record<string, string>> | undefined;
async function loadBrowserTsLibs(): Promise<Readonly<Record<string, string>>> {
  if (!cachedLibs) {
    const mod = await import('./ts-libs');
    cachedLibs = mod.browserTsLibs;
  }
  return cachedLibs;
}

/**
 * Build a complete `BrowserBuildInput` directly from an IndexedDB `BrowserGit` workspace
 * with zero server round-trip.
 */
export async function prepareBrowserWorkspaceBuild(
  workspace: BrowserWorkspaceFiles,
  options: { includeLibraries?: boolean } = {},
): Promise<BrowserBuildInput> {
  const includeLibraries = options.includeLibraries ?? true;
  const rawFiles = await workspace.readAllFiles();
  const keys = Object.keys(rawFiles).sort();

  if (keys.some((p) => p === 'public' || p.startsWith('public/'))) {
    throw compilerProfileError('Browser builds do not support a public/ directory.');
  }

  const files: Record<string, string> = {};
  for (const path of keys) {
    if (ROOT_ALLOWED.has(path) || (path.startsWith('src/') && ALLOWED_TEXT_EXT.test(path))) {
      files['/' + path] = rawFiles[path];
    }
  }

  if (!files['/index.html']) {
    throw compilerProfileError('Missing index.html in the browser workspace.');
  }
  if (!files['/tsconfig.json']) {
    throw compilerProfileError('Missing tsconfig.json in the browser workspace.');
  }

  const sourceBytes = new TextEncoder().encode(JSON.stringify(files)).length;
  if (sourceBytes > limits.sourceBytes) {
    throw compilerProfileError('Browser build source exceeds the 2 MiB source limit.');
  }

  const revision = await sha256(
    JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  );

  // Include registered embedded assets if `napplet.assets.json` declares them.
  if (files['/napplet.assets.json'] && workspace.readBytes) {
    let manifest: { assets?: Array<{ path: string; mime: string; storage: string }> };
    try {
      manifest = JSON.parse(files['/napplet.assets.json']);
    } catch {
      throw compilerProfileError('Invalid JSON in napplet.assets.json.');
    }
    for (const asset of manifest.assets ?? []) {
      if (asset.storage !== 'embedded') continue;
      let safeAssetPath: string;
      try {
        safeAssetPath = gitPath(asset.path);
      } catch {
        throw compilerProfileError(`Invalid embedded asset path: ${asset.path}`);
      }
      if (!safeAssetPath.startsWith('assets/')) {
        throw compilerProfileError(`Invalid embedded asset path: ${asset.path}`);
      }
      const bytes = await workspace.readBytes(safeAssetPath);
      files['/' + safeAssetPath] = `data:${asset.mime};base64,${toBase64(bytes)}`;
    }
  }

  if (includeLibraries) {
    const libs = await loadBrowserTsLibs();
    for (const [path, text] of Object.entries(libs)) {
      files[path] = text;
    }
    if (!files['/node_modules/@napplet/sdk/package.json']) {
      for (const [path, text] of Object.entries(browserVirtualSdkFiles)) {
        files[path] = text;
      }
    }
  }

  const totalBytes = new TextEncoder().encode(JSON.stringify(files)).length;
  if (totalBytes > limits.inputBytes) {
    throw compilerProfileError('Browser build input exceeds the 12 MiB compiler limit.');
  }
  if (Object.keys(files).length > limits.files) {
    throw compilerProfileError('Browser build input exceeds 512 files, including compiler libraries.');
  }

  return { revision, files };
}

export type BrowserCompiledArtifact = {
  html: string;
  artifactHash: string;
  revision: string;
  bytes: number;
  typecheckMs: number;
  buildMs: number;
};

/**
 * Direct zero-server compiler session. Reuses one Web Worker + delta cache in browsers,
 * or executes `compileBrowserProject` directly in headless/test environments.
 */
export class BrowserStudioCompiler {
  private runner?: BrowserBuildRunner;
  private previousJob?: BrowserBuildJob;
  private direct: boolean;

  constructor(options: { direct?: boolean; createWorker?: () => Worker; timeoutMs?: number } = {}) {
    this.direct = options.direct ?? typeof Worker === 'undefined';
    if (!this.direct) {
      const factory =
        options.createWorker ??
        (() =>
          new Worker(new URL('../browser-build.worker.ts', import.meta.url), {
            type: 'module',
          }));
      this.runner = new BrowserBuildRunner(factory, options.timeoutMs);
    }
  }

  async compile(
    workspace: BrowserWorkspaceFiles,
    signal?: AbortSignal,
  ): Promise<{ ok: true; artifact: BrowserCompiledArtifact } | { ok: false; error: string; result: BrowserBuildResult }> {
    signal?.throwIfAborted();
    const input = await prepareBrowserWorkspaceBuild(workspace, { includeLibraries: true });
    signal?.throwIfAborted();
    const job: BrowserBuildJob = { ...input, id: crypto.randomUUID() };

    let result: BrowserBuildResult;
    if (this.direct || !this.runner) {
      const { compileBrowserProject } = await import('../browser-compiler');
      result = await compileBrowserProject(job);
    } else {
      const transfer =
        this.previousJob && this.runner.base === this.previousJob.id
          ? browserBuildDelta(job, this.previousJob)
          : job;
      const onAbort = () => this.runner?.dispose();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        result = await this.runner.build(transfer);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      if (!result.errorKind) {
        this.previousJob = job;
      } else {
        this.previousJob = undefined;
      }
    }

    signal?.throwIfAborted();
    if (result.error || !result.html) {
      return {
        ok: false,
        error: result.error ?? 'Browser compiler returned no HTML output.',
        result,
      };
    }

    const encoded = new TextEncoder().encode(result.html);
    const artifactHash = await sha256(encoded);
    return {
      ok: true,
      artifact: {
        html: result.html,
        artifactHash,
        revision: result.revision,
        bytes: encoded.byteLength,
        typecheckMs: result.typecheckMs,
        buildMs: result.buildMs,
      },
    };
  }

  dispose() {
    this.runner?.dispose();
    this.previousJob = undefined;
  }
}

/**
 * Wrap locally compiled HTML with the exact NIP-5D `PLAYER_CSP`, `no-referrer` meta,
 * and host runtime prelude ready for an opaque `sandbox="allow-scripts"` `srcdoc` iframe.
 */
export async function buildPreviewSrcdoc(
  html: string,
  prelude?: string | ((verifiedHtml: string) => string),
): Promise<{ srcdoc: string; artifactHash: string }> {
  const bytes = new TextEncoder().encode(html);
  const artifactHash = await sha256(bytes);
  const srcdoc = await verifiedDocument(bytes, artifactHash, prelude);
  return { srcdoc, artifactHash };
}

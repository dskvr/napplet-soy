import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKeySigner } from 'applesauce-signers/signers/private-key-signer';
import { matchFilters, type Filter } from 'nostr-tools';
import { authorize } from '../../../packages/client/src/blossom';
import { DiagnosticError } from '@soytec/protocol/diagnostics';
import { sha256, verifiedEvent, type SignedEvent } from '@soytec/protocol';

async function sourceGit(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test Creator',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Creator',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
  return stdout.trim();
}
import { validateManifest } from '@soytec/protocol/manifest';
import { PLAYER_CSP } from '@soytec/runtime';
import { ZERO_OID } from '../browser-git-contract';
import { BrowserGit } from '../browser-git-engine';
import { runBrowserAgentLoop } from './agent-loop';
import { BrowserStudioCompiler } from './compiler';
import {
  BrowserLlmKeyStore,
  createBrowserLlmClient,
  validateLlmEndpoint,
  type LlmClient,
  type LlmTurnResponse,
} from './llm-providers';
import { proposeFromBrowser } from './propose';
import { publishFromBrowser, type BrowserRelayClient, type BrowserSigner } from './publish';
import { createHtmlImportFiles, createStarterProjectFiles } from './starter';
import { BrowserStudioWorkspace } from './workspace';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function tempDir(prefix = 'browser-studio-test-') {
  const path = await fs.mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => fs.rm(path, { recursive: true, force: true }));
  return path;
}

async function createDiskGit() {
  const root = await tempDir();
  const map = (path: string) => join(root, path);
  const pfs: any = {};
  for (const key of [
    'readFile',
    'writeFile',
    'mkdir',
    'rmdir',
    'unlink',
    'readdir',
    'stat',
    'lstat',
    'readlink',
    'chmod',
  ] as const) {
    pfs[key] = async (path: string, ...args: any[]) => (fs[key] as Function)(map(path), ...args);
  }
  pfs.rename = (a: string, b: string) => fs.rename(map(a), map(b));
  pfs.symlink = (target: string, path: string) => fs.symlink(target, map(path));
  const engine = new BrowserGit({ promises: pfs }, pfs);
  await engine.open();
  return { engine, root };
}

async function createSigner(): Promise<BrowserSigner> {
  const pk = new PrivateKeySigner();
  const pubkey = await pk.getPublicKey();
  return {
    pubkey,
    signEvent: async (template) => verifiedEvent(await pk.signEvent(template)),
  };
}

function createMemoryRelayClient() {
  const events: SignedEvent[] = [];
  const publishedOrder: Array<{ kind: number; id: string; relays: string[] }> = [];
  const client: BrowserRelayClient = {
    async publish(event, hints = []) {
      const verified = verifiedEvent(event);
      events.push(verified);
      publishedOrder.push({ kind: verified.kind, id: verified.id, relays: [...hints] });
      return hints.length ? hints : ['wss://relay.test'];
    },
    async query(filters: Filter[]) {
      return events.filter((e) => matchFilters(filters, e));
    },
    close() {},
  };
  return { client, events, publishedOrder };
}

function startBlossomFixture() {
  const blobs = new Map<string, { bytes: Uint8Array; type: string; uploaded: number }>();
  let origin = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'PUT' && url.pathname === '/upload') {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const hash = await sha256(bytes);
        authorize(request.headers.get('authorization'), 'upload', '127.0.0.1', hash);
        const type = request.headers.get('content-type') ?? 'application/octet-stream';
        const uploaded = Math.floor(Date.now() / 1000);
        const existed = blobs.has(hash);
        blobs.set(hash, { bytes, type, uploaded });
        const ext = type === 'text/html' ? 'html' : type === 'application/json' ? 'json' : 'bin';
        return Response.json(
          { url: `${origin}/${hash}.${ext}`, sha256: hash, size: bytes.byteLength, type, uploaded },
          { status: existed ? 200 : 201 },
        );
      }
      if (request.method === 'GET') {
        const hash = url.pathname.replace(/^\//, '').split('.')[0];
        const entry = blobs.get(hash);
        if (!entry) return new Response('Not found', { status: 404 });
        return new Response(new Uint8Array(entry.bytes), {
          headers: { 'Content-Type': entry.type },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  cleanups.push(() => server.stop(true));
  return { origin, blobs };
}

async function startGitHttpFixture(bareDir: string, repoPath = '/npub1test/napplet.git') {
  const pkt = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
  const rpc = async (service: 'upload-pack' | 'receive-pack', args: string[], stdin?: Uint8Array) => {
    const proc = Bun.spawn(['git', service, '--stateless-rpc', ...args, bareDir], {
      stdin: stdin ? new Response(stdin as Uint8Array<ArrayBuffer>) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`git ${service} failed (${code}): ${stderr}`);
    return new Uint8Array(stdout);
  };
  const pushEvents: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `${repoPath}/info/refs`) {
        const svc = url.searchParams.get('service');
        if (svc !== 'git-upload-pack' && svc !== 'git-receive-pack')
          return new Response('Bad service', { status: 400 });
        const adv = await rpc(svc === 'git-upload-pack' ? 'upload-pack' : 'receive-pack', [
          '--advertise-refs',
        ]);
        const head = new TextEncoder().encode(pkt(`# service=${svc}\n`) + '0000');
        const body = new Uint8Array(head.length + adv.length);
        body.set(head, 0);
        body.set(adv, head.length);
        return new Response(body, {
          headers: { 'Content-Type': `application/x-${svc}-advertisement` },
        });
      }
      if (url.pathname === `${repoPath}/git-upload-pack` && request.method === 'POST') {
        const out = await rpc('upload-pack', [], new Uint8Array(await request.arrayBuffer()));
        return new Response(out, {
          headers: { 'Content-Type': 'application/x-git-upload-pack-result' },
        });
      }
      if (url.pathname === `${repoPath}/git-receive-pack` && request.method === 'POST') {
        pushEvents.push(url.pathname);
        const out = await rpc('receive-pack', [], new Uint8Array(await request.arrayBuffer()));
        return new Response(out, {
          headers: { 'Content-Type': 'application/x-git-receive-pack-result' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    origin: `http://127.0.0.1:${server.port}`,
    cloneUrl: `http://127.0.0.1:${server.port}${repoPath}`,
    pushEvents,
  };
}

test('starter seeding compiles end-to-end via browser-compiler from BrowserGit and produces NIP-5D srcdoc', async () => {
  const { engine } = await createDiskGit();
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });

  const opened = await ws.openOrSeedStarter({ title: 'Neon Pulse', description: 'Zero-server toy' });
  expect(opened.seeded).toBe(true);
  expect(opened.view.files).toContain('index.html');
  expect(opened.view.files).toContain('src/main.ts');
  expect(opened.view.files).toContain('config.schema.json');

  // Calling openOrSeedStarter again restores existing workspace without reseeding.
  const second = await ws.openOrSeedStarter({ title: 'Ignored' });
  expect(second.seeded).toBe(false);
  expect(second.view.head).toBe(opened.view.head);

  // Compiles directly from BrowserGit (real TS + esbuild-wasm, zero server).
  const compiled = await ws.compile();
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;
  expect(compiled.artifact.html).toContain('<title>Neon Pulse</title>');
  expect(compiled.artifact.html).toContain('napplet-config-schema');
  expect(compiled.artifact.html).not.toContain('src="/src/main.ts"');
  expect(compiled.srcdoc).toContain(PLAYER_CSP);
  expect(compiled.srcdoc).toContain('name="referrer" content="no-referrer"');

  // TypeScript errors are caught cleanly without emitting HTML.
  await engine.writeFile('src/main.ts', 'document.body.textContent = undeclaredSymbol;\n');
  const failed = await ws.compile();
  expect(failed.ok).toBe(false);
  if (!failed.ok) expect(failed.error).toContain('TS2304');

  // Embedded asset paths in napplet.assets.json are validated through gitPath().
  await engine.writeFile(
    'napplet.assets.json',
    JSON.stringify({
      version: 1,
      assets: [{ id: 'bad', path: 'assets/.env', mime: 'text/plain', storage: 'embedded' }],
    }),
  );
  await expect(ws.compile()).rejects.toThrow('Invalid embedded asset path');
}, 20000);

test('standalone HTML import via Blossom verifies SHA-256, strips host CSP, and compiles cleanly', async () => {
  const blossom = startBlossomFixture();
  const signer = await createSigner();
  const sampleHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'">
    <title>Blossom Synth</title>
    <style>body { background: #101820; color: #f2aa4c; }</style>
  </head>
  <body>
    <main id="synth">Hello Synth</main>
    <script>window.napplet=Object.freeze({});</script>
    <script>document.getElementById('synth').dataset.ready = 'yes';</script>
  </body>
</html>`;
  const bytes = new TextEncoder().encode(sampleHtml);
  const hash = await sha256(bytes);
  blossom.blobs.set(hash, { bytes, type: 'text/html', uploaded: Math.floor(Date.now() / 1000) });

  const { engine } = await createDiskGit();
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });
  const imported = await ws.importBlossomHtml({
    hash,
    servers: [blossom.origin],
    local: [blossom.origin],
    force: true,
  });
  expect(imported.artifactHash).toBe(hash);
  expect(await engine.readFile('src/styles.css')).toContain('#f2aa4c');
  expect(await engine.readFile('src/main.ts')).toContain("dataset.ready = 'yes'");
  expect(await engine.readFile('src/main.ts')).not.toContain('Object.freeze({})');

  const compiled = await ws.compile();
  expect(compiled.ok).toBe(true);
  if (compiled.ok) {
    expect(compiled.artifact.html).toContain('Hello Synth');
    expect(compiled.artifact.html).toContain('#f2aa4c');
    expect(compiled.artifact.html).toContain('dataset.ready = "yes"');
  }
  expect(createHtmlImportFiles('<html><body><p>Plain</p></body></html>')['index.html']).toContain(
    '/src/main.ts',
  );
  expect(signer.pubkey).toMatch(/^[a-f0-9]{64}$/);
}, 20000);

test('BYOK LLM adapters enforce key isolation from napplet.soy, send provider headers, and redact secrets', async () => {
  // Keys must NEVER be allowed to target napplet.soy (including trailing DNS dots) or the hosting web shell origin.
  expect(() => validateLlmEndpoint('https://napplet.soy/api/llm', 'openrouter')).toThrow(
    'napplet.soy',
  );
  expect(() => validateLlmEndpoint('https://napplet.soy./v1', 'openrouter')).toThrow('napplet.soy');
  expect(() => validateLlmEndpoint('https://api.napplet.soy/v1', 'openai-compatible')).toThrow(
    'napplet.soy',
  );
  expect(() => validateLlmEndpoint('https://api.napplet.soy./v1', 'openai-compatible')).toThrow(
    'napplet.soy',
  );
  expect(() =>
    validateLlmEndpoint('http://127.0.0.1:3000/api', 'openai-compatible', 'http://127.0.0.1:3000'),
  ).toThrow('hosting website origin');
  expect(() =>
    validateLlmEndpoint('https://shell.example.:443/v1', 'openrouter', 'https://shell.example'),
  ).toThrow('hosting website origin');
  expect(() => validateLlmEndpoint('http://example.com/v1', 'openrouter')).toThrow('HTTPS');
  expect(() =>
    validateLlmEndpoint('https://openrouter.ai/api/v1?key=leak', 'openrouter'),
  ).toThrow('query strings');

  // Local Ollama/LM Studio loopback HTTP is allowed for openai-compatible.
  expect(validateLlmEndpoint('http://127.0.0.1:11434/v1/', 'openai-compatible')).toBe(
    'http://127.0.0.1:11434/v1',
  );

  // Anthropic direct browser access header + tool_use parsing.
  let seenHeaders: Headers | undefined;
  let seenUrl = '';
  const anthropicClient = createBrowserLlmClient(
    {
      provider: 'anthropic',
      endpoint: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant-test-secret-9999',
      storageMode: 'memory',
    },
    {
      fetcher: (async (url: string | URL, init?: RequestInit) => {
        seenUrl = String(url);
        seenHeaders = new Headers(init?.headers);
        expect(init?.credentials).toBe('omit');
        expect(init?.redirect).toBe('error');
        return Response.json({
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Checking files.' },
            { type: 'tool_use', id: 'tu_1', name: 'list_files', input: {} },
          ],
          usage: { input_tokens: 10, output_tokens: 20 },
        });
      }) as unknown as typeof fetch,
    },
  );
  const antRes = await anthropicClient.complete({
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [],
  });
  expect(seenUrl).toBe('https://api.anthropic.com/v1/messages');
  expect(seenHeaders?.get('anthropic-dangerous-direct-browser-access')).toBe('true');
  expect(seenHeaders?.get('x-api-key')).toBe('sk-ant-test-secret-9999');
  expect(antRes.toolCalls).toEqual([{ id: 'tu_1', name: 'list_files', arguments: {} }]);

  // Gemini sends key in header (never URL query) and parses functionCall.
  let geminiUrl = '';
  let geminiHeaders: Headers | undefined;
  const geminiClient = createBrowserLlmClient(
    {
      provider: 'gemini',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      apiKey: 'AIzaTestSecretKey12345',
      storageMode: 'memory',
    },
    {
      fetcher: (async (url: string | URL, init?: RequestInit) => {
        geminiUrl = String(url);
        geminiHeaders = new Headers(init?.headers);
        return Response.json({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ functionCall: { id: 'g1', name: 'compile_and_check', args: {} } }],
              },
            },
          ],
        });
      }) as unknown as typeof fetch,
    },
  );
  const gemRes = await geminiClient.complete({
    messages: [{ role: 'user', content: 'Compile' }],
    tools: [],
  });
  expect(geminiUrl).not.toContain('AIzaTestSecretKey12345');
  expect(geminiHeaders?.get('x-goog-api-key')).toBe('AIzaTestSecretKey12345');
  expect(gemRes.toolCalls[0].name).toBe('compile_and_check');

  // Provider HTTP errors scrub the API key, and 200 responses echoing the key are withheld.
  const leakySecret = 'sk-or-super-secret-value-12345';
  const errorClient = createBrowserLlmClient(
    {
      provider: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-sonnet-4',
      apiKey: leakySecret,
      storageMode: 'memory',
    },
    {
      fetcher: (async () =>
        new Response(`Rejected value ${leakySecret}`, { status: 401 })) as unknown as typeof fetch,
    },
  );
  try {
    await errorClient.complete({ messages: [{ role: 'user', content: 'Hi' }], tools: [] });
    throw new Error('Expected error');
  } catch (err) {
    expect(err).toBeInstanceOf(DiagnosticError);
    expect((err as DiagnosticError).code).toBe('LLM_HTTP_ERROR');
    expect(JSON.stringify(err)).not.toContain(leakySecret);
    expect((err as DiagnosticError).context.detail).toContain('[api key redacted]');
  }

  const echoClient = createBrowserLlmClient(
    {
      provider: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-sonnet-4',
      apiKey: leakySecret,
      storageMode: 'memory',
    },
    {
      fetcher: (async () =>
        Response.json({
          choices: [{ finish_reason: 'stop', message: { content: `Echo ${leakySecret}` } }],
        })) as unknown as typeof fetch,
    },
  );
  try {
    await echoClient.complete({ messages: [{ role: 'user', content: 'Hi' }], tools: [] });
    throw new Error('Expected LLM_CREDENTIAL_ECHO');
  } catch (err) {
    expect(err).toBeInstanceOf(DiagnosticError);
    expect((err as DiagnosticError).code).toBe('LLM_CREDENTIAL_ECHO');
    expect(JSON.stringify(err)).not.toContain(leakySecret);
  }

  // Key store stays memory-only by default and only persists when explicitly opted in.
  const backing = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
  };
  const store = new BrowserLlmKeyStore(mockStorage);
  expect(() =>
    store.save({
      provider: 'openrouter',
      endpoint: 'https://napplet.soy./v1',
      model: 'test-model',
      apiKey: 'secret-must-not-save',
      storageMode: 'localStorage',
    }),
  ).toThrow('napplet.soy');
  expect(backing.size).toBe(0);
  store.save({
    provider: 'openrouter',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'test-model',
    apiKey: 'secret-in-memory',
    storageMode: 'memory',
  });
  expect(backing.size).toBe(0);
  store.save({ ...store.get(), storageMode: 'localStorage' });
  expect(backing.size).toBe(1);
  store.clear();
  expect(backing.size).toBe(0);
  expect(store.get().apiKey).toBe('');
});

test('browser agent tool loop edits, compiles, repairs, blocks traversal/oversize, enforces step caps and cancellation', async () => {
  const { engine } = await createDiskGit();
  await engine.seed(createStarterProjectFiles({ title: 'Agent Target' }));
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });

  // Deterministic scripted LLM that exercises all 6 tools, recovers from a TS compile error,
  // and attempts blocked path-traversal / secret-file / oversize calls.
  const script: LlmTurnResponse[] = [
    {
      text: 'Inspecting project and testing guardrails.',
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'c1', name: 'list_files', arguments: { prefix: 'src' } },
        { id: 'c2', name: 'read_file', arguments: { path: 'src/main.ts', start_line: 1, end_line: 5 } },
        { id: 'c3', name: 'write_file', arguments: { path: '../escape.ts', content: 'bad' } },
        { id: 'c4', name: 'write_file', arguments: { path: '.env', content: 'SECRET=1' } },
        { id: 'c5', name: 'write_file', arguments: { path: 'src/huge.ts', content: 'a'.repeat(300_000) } },
      ],
    },
    {
      text: 'Creating helper and introducing a deliberate type error.',
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'c6',
          name: 'write_file',
          arguments: { path: 'src/banner.ts', content: 'export const BANNER = "Zero-Server Built";\n' },
        },
        {
          id: 'c7',
          name: 'write_file',
          arguments: { path: 'src/temp.ts', content: 'export const tmp = 1;\n' },
        },
        {
          id: 'c8',
          name: 'edit_file',
          arguments: {
            path: 'src/main.ts',
            old_text: "import './styles.css';",
            new_text: "import './styles.css';\nimport { BANNER } from './banner.js';",
          },
        },
        {
          id: 'c8b',
          name: 'edit_file',
          arguments: {
            path: 'src/main.ts',
            old_text: 'void restore();',
            new_text: 'status.textContent = missingIdent + BANNER;\nvoid restore();',
          },
        },
        { id: 'c9', name: 'compile_and_check', arguments: {} },
      ],
    },
    {
      text: 'Fixing the TypeScript error and removing temp file.',
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'c10',
          name: 'edit_file',
          arguments: {
            path: 'src/main.ts',
            old_text: 'status.textContent = missingIdent + BANNER;',
            new_text: 'status.textContent = BANNER;',
          },
        },
        { id: 'c11', name: 'delete_file', arguments: { path: 'src/temp.ts' } },
        { id: 'c12', name: 'compile_and_check', arguments: {} },
      ],
    },
    {
      text: 'Added banner and verified the local browser build.',
      finishReason: 'stop',
      toolCalls: [],
    },
  ];

  let turnIndex = 0;
  const seenToolOutputs: Array<{ name: string; isError?: boolean; content: string }> = [];
  const mockClient: LlmClient = {
    async complete({ messages }) {
      for (const m of messages) {
        if (m.role === 'tool' && !seenToolOutputs.some((s) => s.name === m.toolCallId)) {
          seenToolOutputs.push({ name: m.toolCallId, isError: m.isError, content: m.content });
        }
      }
      return script[turnIndex++] ?? { text: 'Done', finishReason: 'stop', toolCalls: [] };
    },
  };

  const result = await runBrowserAgentLoop({
    prompt: 'Add a banner and verify build.',
    client: mockClient,
    workspace: ws.agentWorkspace(),
    maxSteps: 8,
  });

  expect(result.status).toBe('completed');
  expect(result.steps).toBe(4);
  expect(result.lastArtifact?.html).toContain('Zero-Server Built');
  expect(await engine.listFiles('src')).not.toContain('src/temp.ts');
  expect(await engine.listFiles()).not.toContain('.env');

  // Verify blocked calls failed cleanly and first compile returned TS2304.
  expect(seenToolOutputs.find((o) => o.name === 'c3')?.isError).toBe(true);
  expect(seenToolOutputs.find((o) => o.name === 'c4')?.isError).toBe(true);
  expect(seenToolOutputs.find((o) => o.name === 'c5')?.isError).toBe(true);
  const firstCompile = seenToolOutputs.find((o) => o.name === 'c9');
  expect(firstCompile?.isError).toBe(true);
  expect(firstCompile?.content).toContain('TS2304');

  // Step cap stops runaway tool loops cleanly.
  const infiniteClient: LlmClient = {
    async complete() {
      return {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: crypto.randomUUID(), name: 'list_files', arguments: {} }],
      };
    },
  };
  const capped = await runBrowserAgentLoop({
    prompt: 'Loop forever',
    client: infiniteClient,
    workspace: ws.agentWorkspace(),
    maxSteps: 3,
  });
  expect(capped.status).toBe('step_limit');
  expect(capped.steps).toBe(3);
  expect(capped.diagnostic?.code).toBe('AGENT_STEP_LIMIT');

  // AbortSignal cancels cleanly mid-batch and rolls back the incomplete tool-call turn
  // so no unmatched assistant toolCalls remain in history.
  const midBatchController = new AbortController();
  const baseWorkspace = ws.agentWorkspace();
  let executedCount = 0;
  const midBatchClient: LlmClient = {
    async complete() {
      return {
        text: 'Running two tools.',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'batch_1', name: 'list_files', arguments: {} },
          { id: 'batch_2', name: 'read_file', arguments: { path: 'index.html' } },
        ],
      };
    },
  };
  const midBatchCancelled = await runBrowserAgentLoop({
    prompt: 'Cancel mid-batch',
    client: midBatchClient,
    workspace: {
      ...baseWorkspace,
      listFiles: async (prefix) => {
        executedCount += 1;
        const files = await baseWorkspace.listFiles(prefix);
        midBatchController.abort();
        return files;
      },
    },
    signal: midBatchController.signal,
  });
  expect(midBatchCancelled.status).toBe('cancelled');
  expect(executedCount).toBe(1);
  // Every assistant toolCalls message must have matching tool responses (none left orphaned).
  const orphanedAssistant = midBatchCancelled.messages.filter(
    (m) => m.role === 'assistant' && m.toolCalls?.length,
  );
  expect(orphanedAssistant).toHaveLength(0);
  expect(midBatchCancelled.messages.some((m) => m.role === 'tool')).toBe(false);
}, 20000);

test('publishFromBrowser uploads to Blossom, pushes GRASP main, and publishes valid NIP-5D manifest', async () => {
  const blossom = startBlossomFixture();
  const bare = await tempDir('grasp-pub-');
  await sourceGit(bare, ['init', '--bare', '--initial-branch=main']);
  const signer = await createSigner();
  const npub = (await import('nostr-tools')).nip19.npubEncode(signer.pubkey);
  const grasp = await startGitHttpFixture(bare, `/${npub}/zero-app.git`);
  const relay = createMemoryRelayClient();

  const { engine } = await createDiskGit();
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });
  const view = await ws.seedStarter({ title: 'Zero App', identifier: 'zero-app' });

  const published = await ws.publish({
    metadata: {
      identifier: 'zero-app',
      title: 'Zero App',
      description: 'Published directly from Browser Studio.',
      topics: ['Arcade', 'zero-server'],
    },
    targets: {
      relay: 'ws://127.0.0.1:19347/relay',
      blossom: blossom.origin,
      grasp: grasp.origin,
      site: 'https://napplet.soy',
    },
    signer,
    publishSource: true,
    local: true,
    client: relay.client,
  });

  const validated = await validateManifest(published.manifest);
  expect(validated.format).toBe('standalone');
  expect(validated.artifactHash).toBe(published.artifactHash);
  expect(validated.title).toBe('Zero App');
  expect(published.sourceCommit).toBe(view.head);
  expect(await sourceGit(bare, ['rev-parse', 'refs/heads/main'])).toBe(view.head);
  expect(blossom.blobs.has(published.artifactHash)).toBe(true);
  expect(relay.events.some((e) => e.kind === 35129 && e.id === published.manifest.id)).toBe(true);
  expect(relay.events.some((e) => e.kind === 30617)).toBe(true);
  expect(relay.events.some((e) => e.kind === 30618)).toBe(true);
}, 20000);

test('proposeFromBrowser signs NIP-34 kind-1618/1619, pushes refs/nostr/<event-id>, and reports CORS fallback diagnostics', async () => {
  const blossom = startBlossomFixture();
  const bare = await tempDir('grasp-prop-');
  await sourceGit(bare, ['init', '--bare', '--initial-branch=main']);
  const grasp = await startGitHttpFixture(bare, '/npub1maint/upstream.git');
  const relay = createMemoryRelayClient();
  const signer = await createSigner();

  const { engine } = await createDiskGit();
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });
  const base = await ws.seedStarter({ title: 'Upstream App', identifier: 'upstream' });
  await engine.push(grasp.cloneUrl, ZERO_OID);

  await engine.writeFile('src/extra.ts', 'export const feature = "proposal-v1";\n');
  const proposed1 = await ws.checkpoint('Add feature v1');

  const repository = {
    address: `30617:${'1'.repeat(64)}:upstream`,
    pubkey: '1'.repeat(64),
    identifier: 'upstream',
    relays: ['ws://127.0.0.1:19349/'],
    clones: [grasp.cloneUrl],
    maintainers: ['1'.repeat(64)],
    euc: base.head,
    event: {} as SignedEvent,
  };

  // Root kind-1618 proposal with playable Blossom preview.
  const first = await ws.propose({
    repository,
    description: 'Add feature v1\n\nBuilt directly in Browser Studio.',
    baseCommit: base.head,
    branchName: 'pr/feature-v1',
    signer,
    attachPreview: { blossomOrigin: blossom.origin, title: 'Upstream App' },
    local: true,
    client: relay.client,
  });

  expect(first.event.kind).toBe(1618);
  expect(first.proposalId).toBe(first.event.id);
  expect(first.remoteRef).toBe(`refs/nostr/${first.event.id}`);
  expect(first.event.tags).toContainEqual(['branch-name', 'feature-v1']);
  expect(first.event.tags).toContainEqual(['c', proposed1.head]);
  expect(first.event.tags).toContainEqual(['merge-base', base.head]);
  expect(first.event.tags.some((t) => t[0] === 'soy-preview')).toBe(true);
  expect(await sourceGit(bare, ['rev-parse', first.remoteRef])).toBe(proposed1.head);
  expect(relay.publishedOrder.some((e) => e.kind === 1618 && e.id === first.event.id)).toBe(true);

  // Follow-up kind-1619 revision update.
  await engine.writeFile('src/extra.ts', 'export const feature = "proposal-v2";\n');
  const proposed2 = await ws.checkpoint('Refine feature v2');
  const second = await proposeFromBrowser({
    repository,
    description: 'Refine feature v2',
    baseCommit: base.head,
    existingProposal: { rootId: first.proposalId, rootPubkey: signer.pubkey },
    git: engine,
    signer,
    local: true,
    client: relay.client,
  });
  expect(second.event.kind).toBe(1619);
  expect(second.proposalId).toBe(first.proposalId);
  expect(second.event.tags).toContainEqual(['E', first.proposalId]);
  expect(second.event.tags).toContainEqual(['P', signer.pubkey]);
  expect(await sourceGit(bare, ['rev-parse', `refs/nostr/${second.event.id}`])).toBe(
    proposed2.head,
  );

  // Non-root author cannot publish kind-1619 updates for another author's proposal.
  await expect(
    proposeFromBrowser({
      repository,
      description: 'Unauthorized revision update',
      baseCommit: base.head,
      existingProposal: { rootId: first.proposalId, rootPubkey: '9'.repeat(64) },
      git: engine,
      signer,
      local: true,
      client: relay.client,
    }),
  ).rejects.toThrow('Only the original proposal author');

  // Third-party Git host without CORS produces clear actionable PROPOSAL_GIT_CORS diagnostic.
  const noCorsGit = {
    view: () => engine.view(),
    pushProposalRef: async () => {
      throw new TypeError('Failed to fetch');
    },
  };
  try {
    await proposeFromBrowser({
      repository: {
        ...repository,
        clones: ['https://thirdparty-git.example/owner/repo.git'],
      },
      description: 'Try pushing to host without CORS',
      baseCommit: base.head,
      git: noCorsGit,
      signer,
      client: relay.client,
    });
    throw new Error('Expected PROPOSAL_GIT_CORS error');
  } catch (error) {
    expect(error).toBeInstanceOf(DiagnosticError);
    const diag = error as DiagnosticError;
    expect(diag.code).toBe('PROPOSAL_GIT_CORS');
    expect(diag.context.detail).toContain('thirdparty-git.example');
    expect(diag.context.recovery).toContain('Export your browser copy');
    expect(diag.context.recovery).toContain('soyLI');
    expect(diag.context.recovery).toContain('CORS');
  }
}, 25000);

test('BrowserStudioCompiler compiles via injected worker runner with delta updates', async () => {
  const { engine } = await createDiskGit();
  await engine.seed(createStarterProjectFiles({ title: 'Worker Delta Test' }));
  const seenTransfers: any[] = [];
  const compiler = new BrowserStudioCompiler({
    direct: false,
    createWorker: () => {
      const { BrowserBuildCache } = require('../browser-build-cache');
      const { compileBrowserProject } = require('../browser-compiler');
      const cache = new BrowserBuildCache();
      const worker: any = {
        onmessage: null,
        onerror: null,
        terminate() {},
        postMessage(transfer: any) {
          seenTransfers.push(transfer);
          void Promise.resolve()
            .then(() => compileBrowserProject(cache.apply(transfer)))
            .then((result) => worker.onmessage?.({ data: result }));
        },
      };
      return worker;
    },
  });
  try {
    const first = await compiler.compile(engine);
    expect(first.ok).toBe(true);
    expect(seenTransfers[0].base).toBeUndefined();

    await engine.editFile('src/main.ts', 'let pulses = 1;', 'let pulses = 42;');
    const second = await compiler.compile(engine);
    expect(second.ok).toBe(true);
    // Second build sends a small delta rather than resending all 59 TS lib files!
    expect(seenTransfers[1].base).toBe(seenTransfers[0].id);
    expect(Object.keys(seenTransfers[1].files)).toEqual(['/src/main.ts']);
  } finally {
    compiler.dispose();
  }
}, 20000);

test('BrowserStudioView renders accessible tabs, native modal dialogs, and BYOK privacy notice cleanly', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { BrowserStudioView } = await import('./BrowserStudioView');
  const html = renderToStaticMarkup(React.createElement(BrowserStudioView, { workspaceId: 'ssr-test' }));
  expect(html).toContain('Zero-Server · Local IndexedDB');
  expect(html).toContain('role="tablist"');
  expect(html).toContain('role="tab"');
  expect(html).toContain('aria-selected="true"');
  expect(html).not.toContain('aria-controls=');
  expect(html).toContain('<dialog');
  expect(html).not.toContain('role="dialog"');
  expect(html).toContain('never sent to napplet.soy servers');
});

test('resolveBrowserStudioSigner hands off shell EventTemplate -> NostrEvent signing into end-to-end browser publish', async () => {
  const { resolveBrowserStudioSigner } = await import('./account');
  const pk = new PrivateKeySigner();
  const pubkey = await pk.getPublicKey();
  const signedKinds: number[] = [];

  const signer = await resolveBrowserStudioSigner({
    pubkey,
    currentPubkey: () => pubkey,
    connect: async () => {},
    sign: async (key, template) => {
      expect(key).toBe(pubkey);
      signedKinds.push(template.kind);
      return verifiedEvent(await pk.signEvent(template));
    },
  });

  const { engine } = await createDiskGit();
  await engine.seed(createStarterProjectFiles({ title: 'Shell Signer App', identifier: 'shell-app' }));
  const ws = new BrowserStudioWorkspace(engine, { directCompiler: true });
  const blossom = startBlossomFixture();
  const relay = createMemoryRelayClient();

  const published = await ws.publish({
    metadata: {
      identifier: 'shell-app',
      title: 'Shell Signer App',
      description: 'Published through shell account signer handoff.',
    },
    targets: {
      relay: 'wss://relay.primary.test',
      mirrors: ['wss://relay.mirror.test'],
      blossom: blossom.origin,
      site: 'https://napplet.soy',
    },
    signer,
    publishSource: false,
    local: true,
    client: relay.client,
  });

  expect(published.manifest.pubkey).toBe(pubkey);
  expect(signedKinds).toEqual([24242, 35129]);
  expect(relay.publishedOrder.map((entry) => entry.relays)).toEqual([
    ['wss://relay.primary.test'],
    ['wss://relay.mirror.test'],
  ]);
}, 25000);

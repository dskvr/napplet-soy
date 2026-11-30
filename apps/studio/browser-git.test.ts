import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrowserGit, boundedGitHttp, verifyReceivePackCommand } from './browser-git-engine';
import { ZERO_OID, gitDigest, gitPath, gitProposalRef, type GitSnapshot } from './browser-git-contract';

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

async function exportBrowserGit(root: string): Promise<GitSnapshot> {
  const head = await sourceGit(root, ['rev-parse', 'HEAD']);
  const paths = [
    ...new Set(
      (await sourceGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
        .split('\0')
        .filter(Boolean),
    ),
  ].sort();
  const files: GitSnapshot['files'] = [];
  for (const path of paths) {
    gitPath(path);
    try {
      const stat = await fs.lstat(join(root, path));
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Unsafe source file');
      const bytes = await fs.readFile(join(root, path));
      files.push({ path, data: Buffer.from(bytes).toString('base64') });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
  }
  const proc = Bun.spawn(['git', '-c', 'core.hooksPath=/dev/null', 'pack-objects', '--stdout', '--revs'], {
    cwd: root,
    stdin: new Blob([head + '\n']),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [pack, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  if (code !== 0) throw new Error('git pack-objects failed');
  const revision = await gitDigest(JSON.stringify({ head, files }));
  return { head, files, revision, pack: Buffer.from(pack).toString('base64') };
}

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await fs.rm(path, { recursive: true, force: true });
});
async function folder() {
  const path = await fs.mkdtemp(join(tmpdir(), 'studio-browser-git-'));
  temporary.push(path);
  return path;
}
async function repository() {
  const path = await folder();
  await sourceGit(path, ['init', '--initial-branch=main']);
  await fs.writeFile(join(path, 'index.html'), '<h1>First</h1>');
  await sourceGit(path, ['add', '.']);
  await sourceGit(path, ['commit', '-m', 'Original']);
  await fs.writeFile(join(path, 'README.md'), 'Second commit');
  await sourceGit(path, ['add', '.']);
  await sourceGit(path, ['commit', '-m', 'Readme']);
  return path;
}
async function browserDisk(existing?: string) {
  const root = existing ?? (await folder());
  // Same engine and filesystem interface as the worker, rooted in a disposable directory.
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

test('browser checkpoints preserve native ancestry, working files, reloads and backup round trips', async () => {
  const source = await repository();
  await fs.writeFile(join(source, 'README.md'), 'Uncommitted native edit');
  await fs.writeFile(join(source, 'extra.txt'), 'Untracked native file');
  await fs.unlink(join(source, 'index.html'));
  const before = await sourceGit(source, ['status', '--porcelain']);
  const snapshot = await exportBrowserGit(source);
  const { engine, root } = await browserDisk();
  const imported = await engine.import(snapshot);
  expect(imported.head).toBe(snapshot.head);
  expect(imported.log.map((c) => c.message)).toEqual(['Readme', 'Original']);
  expect(imported.changes).toHaveLength(3);
  expect(await engine.read('README.md')).toBe('Uncommitted native edit');
  expect(await engine.diff('README.md')).toMatchObject({
    before: 'Second commit',
    after: 'Uncommitted native edit',
  });
  await engine.write('README.md', 'Browser edit', 'Uncommitted native edit');
  const checkpoint = await engine.commit('Browser checkpoint', imported.head);
  expect(checkpoint.changes).toHaveLength(0);
  expect(checkpoint.log[1].oid).toBe(snapshot.head);
  const reopened = (await browserDisk(root)).engine;
  expect((await reopened.view()).head).toBe(checkpoint.head);
  const backup = await reopened.export();
  const restored = (await browserDisk()).engine;
  expect((await restored.import(backup)).head).toBe(checkpoint.head);
  expect(await restored.read('README.md')).toBe('Browser edit');
  expect(await sourceGit(source, ['status', '--porcelain'])).toBe(before);
  expect(await sourceGit(source, ['rev-parse', 'HEAD'])).toBe(snapshot.head);
});

test('stale edits, concurrent HEADs, corrupt imports and Studio refresh cannot overwrite browser work', async () => {
  const source = await repository();
  const snapshot = await exportBrowserGit(source);
  const { engine } = await browserDisk();
  await engine.import(snapshot);
  await engine.write('README.md', 'Browser work', 'Second commit');
  await expect(engine.write('README.md', 'Lost update', 'Second commit')).rejects.toThrow(
    'another tab',
  );
  await expect(engine.commit('stale', 'a'.repeat(40))).rejects.toThrow('HEAD changed');
  await fs.writeFile(join(source, 'README.md'), 'New Studio work');
  await expect(engine.import(await exportBrowserGit(source))).rejects.toThrow(
    'no files were overwritten',
  );
  // Same source snapshot is a no-op, including with unsaved browser changes.
  expect((await engine.import(snapshot)).changes).toHaveLength(1);
  expect(await engine.read('README.md')).toBe('Browser work');
  const other = (await browserDisk()).engine;
  await other.import(snapshot);
  const newer = await exportBrowserGit(source);
  await expect(other.import({ ...newer, pack: btoa('corrupt') })).rejects.toThrow();
  expect(await other.read('README.md')).toBe('Second commit');
});

test('browser git path validation refuses traversal, credential files, and links', async () => {
  const source = await repository();
  await fs.writeFile(join(source, '.env'), 'FAKE_KEY=not-a-real-key');
  await expect(exportBrowserGit(source)).rejects.toThrow();
  await fs.unlink(join(source, '.env'));
  await fs.symlink('README.md', join(source, 'alias.md'));
  await expect(exportBrowserGit(source)).rejects.toThrow();
  expect((await fs.lstat(join(source, 'alias.md'))).isSymbolicLink()).toBe(true);
  for (const path of ['../escape', '/absolute', '.git/config', '.env', 'folder/.env.secret'])
    expect(() => gitPath(path)).toThrow();
});

async function startSmartHttpGitFixture(bareRepoDir: string, repoPath = '/npub1test/demo.git') {
  const pktLine = (text: string) =>
    (text.length + 4).toString(16).padStart(4, '0') + text;
  const runGitRpc = async (service: 'upload-pack' | 'receive-pack', args: string[], stdin?: Uint8Array) => {
    const proc = Bun.spawn(['git', service, '--stateless-rpc', ...args, bareRepoDir], {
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

  const seenInfoRefHeaders: Array<string | null> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `${repoPath}/info/refs`) {
        seenInfoRefHeaders.push(request.headers.get('git-protocol'));
        const svc = url.searchParams.get('service');
        if (svc !== 'git-upload-pack' && svc !== 'git-receive-pack') {
          return new Response('Unsupported service', { status: 400 });
        }
        const sub = svc === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
        const adv = await runGitRpc(sub, ['--advertise-refs']);
        const header = new TextEncoder().encode(pktLine(`# service=${svc}\n`) + '0000');
        const body = new Uint8Array(header.length + adv.length);
        body.set(header, 0);
        body.set(adv, header.length);
        return new Response(body, {
          headers: {
            'Content-Type': `application/x-${svc}-advertisement`,
            'Access-Control-Allow-Origin': '*',
          },
        });
      }
      if (url.pathname === `${repoPath}/git-upload-pack` && request.method === 'POST') {
        const reqBytes = new Uint8Array(await request.arrayBuffer());
        const out = await runGitRpc('upload-pack', [], reqBytes);
        return new Response(out, {
          headers: {
            'Content-Type': 'application/x-git-upload-pack-result',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }
      if (url.pathname === `${repoPath}/git-receive-pack` && request.method === 'POST') {
        const reqBytes = new Uint8Array(await request.arrayBuffer());
        const out = await runGitRpc('receive-pack', [], reqBytes);
        return new Response(out, {
          headers: {
            'Content-Type': 'application/x-git-receive-pack-result',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}${repoPath}`,
    seenInfoRefHeaders,
    stop: () => server.stop(true),
  };
}

test('BrowserGit.seed initializes a starter repository directly without server export and protects local edits', async () => {
  const { engine, root } = await browserDisk();
  const seeded = await engine.seed(
    {
      'index.html': '<!doctype html><script type="module" src="/src/main.ts"></script>',
      'src/main.ts': 'console.log("hello");\n',
    },
    { message: 'Seed starter' },
  );
  expect(seeded.head).toMatch(/^[a-f0-9]{40}$/);
  expect(seeded.base).toBe(seeded.head);
  expect(seeded.revision).toBe(`seed:${seeded.head}`);
  expect(seeded.changes).toHaveLength(0);
  expect(seeded.files).toEqual(['index.html', 'src/main.ts']);
  expect(await engine.rootCommit()).toBe(seeded.head);

  // Persists across reload.
  const reopened = (await browserDisk(root)).engine;
  expect((await reopened.view()).head).toBe(seeded.head);
  expect(await reopened.readFile('src/main.ts')).toBe('console.log("hello");\n');

  // Dirty local work cannot be overwritten unless force: true.
  await reopened.writeFile('src/main.ts', 'console.log("edited");\n');
  await expect(reopened.seed({ 'index.html': '<h1>Overwrite</h1>' })).rejects.toThrow(
    'no files were overwritten',
  );
  const replaced = await reopened.seed({ 'index.html': '<h1>Forced</h1>' }, { force: true });
  expect(replaced.files).toEqual(['index.html']);

  // Rejects private/traversal paths during seed.
  await expect(engine.seed({ '../escape.ts': 'bad' }, { force: true })).rejects.toThrow();
  await expect(engine.seed({ '.env': 'SECRET=1' }, { force: true })).rejects.toThrow();
});

test('BrowserGit agent file helpers list, write, edit, delete safely with size and path bounds', async () => {
  const { engine } = await browserDisk();
  await engine.seed({
    'index.html': '<h1>App</h1>',
    'src/main.ts': 'const a = 1;\nconst b = 1;\n',
  });

  expect(await engine.listFiles()).toEqual(['index.html', 'src/main.ts']);
  expect(await engine.listFiles('src')).toEqual(['src/main.ts']);
  await expect(engine.listFiles('../etc')).rejects.toThrow();

  // writeFile creates nested directories and new files.
  const afterCreate = await engine.writeFile('src/util/math.ts', 'export const add = (x: number) => x + 1;\n');
  expect(afterCreate.files).toContain('src/util/math.ts');

  // editFile enforces unique match unless replaceAll is true, and treats $& literally.
  await expect(engine.editFile('src/main.ts', 'const ', 'let ')).rejects.toThrow('matched 2 times');
  const multi = await engine.editFile('src/main.ts', 'const ', 'let ', { replaceAll: true });
  expect(multi.replacements).toBe(2);
  expect(await engine.readFile('src/main.ts')).toBe('let a = 1;\nlet b = 1;\n');

  const literal = await engine.editFile('src/main.ts', 'let a = 1;', 'let a = "$&";');
  expect(literal.replacements).toBe(1);
  expect(await engine.readFile('src/main.ts')).toContain('"$&"');

  // Oversized writes and private paths are rejected.
  await expect(engine.writeFile('src/big.ts', 'x'.repeat(260 * 1024))).rejects.toThrow('256 KiB');
  await expect(engine.writeFile('.env.local', 'API_KEY=bad')).rejects.toThrow('private files');
  await expect(engine.writeFile('../outside.ts', 'bad')).rejects.toThrow();

  // deleteFile removes file and cleans empty parent directories.
  const afterDelete = await engine.deleteFile('src/util/math.ts');
  expect(afterDelete.files).not.toContain('src/util/math.ts');
  await expect(engine.deleteFile('src/missing.ts')).rejects.toThrow('File not found');
});

test('BrowserGit.pushProposalRef pushes refs/nostr/<event-id>, verifies read-back and enforces old-OID safety', async () => {
  const bare = await folder();
  await sourceGit(bare, ['init', '--bare', '--initial-branch=main']);
  const remote = await startSmartHttpGitFixture(bare);
  try {
    const { engine } = await browserDisk();
    const initial = await engine.seed({
      'index.html': '<h1>Upstream</h1>',
      'src/main.ts': 'export const version = 1;\n',
    });
    // Initial push of refs/heads/main using ZERO_OID.
    expect(await engine.push(remote.url, ZERO_OID)).toBe(initial.head);
    expect(await sourceGit(bare, ['rev-parse', 'refs/heads/main'])).toBe(initial.head);

    // Create a new local commit for the proposal.
    await engine.writeFile('src/main.ts', 'export const version = 2;\n');
    const proposed = await engine.commit('Improve version', initial.head);
    expect(await engine.mergeBase(initial.head, proposed.head)).toBe(initial.head);

    const eventId = 'a'.repeat(64);
    const ref = gitProposalRef(eventId);
    expect(ref).toBe(`refs/nostr/${eventId}`);

    // Dirty tree or wrong expectedCommit or bad eventId must fail before pushing.
    await expect(engine.pushProposalRef(remote.url, 'not-hex')).rejects.toThrow('64-character');
    await expect(engine.pushProposalRef(remote.url, eventId, initial.head)).rejects.toThrow(
      'HEAD changed',
    );

    // Push immutable proposal ref to local smart-HTTP server.
    const result = await engine.pushProposalRef(remote.url, eventId, proposed.head);
    expect(result).toEqual({ ref, commit: proposed.head, alreadyHosted: false });
    expect(await sourceGit(bare, ['rev-parse', ref])).toBe(proposed.head);

    // Idempotent retry for the exact same commit returns alreadyHosted: true.
    const retry = await engine.pushProposalRef(remote.url, eventId, proposed.head);
    expect(retry).toEqual({ ref, commit: proposed.head, alreadyHosted: true });

    // Refusing to overwrite an existing refs/nostr/<event-id> with a DIFFERENT commit.
    await engine.writeFile('src/main.ts', 'export const version = 3;\n');
    const newer = await engine.commit('Another change', proposed.head);
    await expect(engine.pushProposalRef(remote.url, eventId, newer.head)).rejects.toThrow(
      'refusing to overwrite an immutable proposal ref',
    );
    expect(await sourceGit(bare, ['rev-parse', ref])).toBe(proposed.head);
    // listServerRefs uses protocolVersion: 1 so no non-safelisted Git-Protocol header is needed.
    expect(remote.seenInfoRefHeaders.length).toBeGreaterThan(0);
    expect(remote.seenInfoRefHeaders.every((v) => v === null)).toBe(true);
  } finally {
    remote.stop();
  }
});

test('verifyReceivePackCommand and boundedGitHttp enforce strict pkt-line ref/OID and CORS diagnostics', async () => {
  const newOid = 'b'.repeat(40);
  const eventId = 'c'.repeat(64);
  const ref = `refs/nostr/${eventId}`;
  const makePkt = (cmd: string, trailing = '0000PACK') => {
    const line = `${cmd}\0report-status\n`;
    const len = (line.length + 4).toString(16).padStart(4, '0');
    return new TextEncoder().encode(len + line + trailing);
  };

  expect(() =>
    verifyReceivePackCommand(makePkt(`${ZERO_OID} ${newOid} ${ref}`), {
      oldOid: ZERO_OID,
      newOid,
      ref,
    }),
  ).not.toThrow();

  // Wrong old OID rejected.
  expect(() =>
    verifyReceivePackCommand(makePkt(`${'1'.repeat(40)} ${newOid} ${ref}`), {
      oldOid: ZERO_OID,
      newOid,
      ref,
    }),
  ).toThrow('GRASP changed');

  // Wrong ref rejected.
  expect(() =>
    verifyReceivePackCommand(makePkt(`${ZERO_OID} ${newOid} refs/heads/main`), {
      oldOid: ZERO_OID,
      newOid,
      ref,
    }),
  ).toThrow('unexpected ref');

  // Multiple ref updates in one push (missing 0000 flush-pkt) rejected.
  expect(() =>
    verifyReceivePackCommand(makePkt(`${ZERO_OID} ${newOid} ${ref}`, '0060extra'), {
      oldOid: ZERO_OID,
      newOid,
      ref,
    }),
  ).toThrow('multiple ref updates');

  // CORS/network fetch failure surfaces actionable CORS diagnostic.
  const corsHttp = boundedGitHttp(
    'https://git.example/npub1test/demo.git',
    undefined,
    (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch,
  );
  await expect(
    corsHttp.request({
      url: 'https://git.example/npub1test/demo.git/info/refs?service=git-receive-pack',
      method: 'GET',
      headers: {},
    }),
  ).rejects.toThrow('CORS');
});

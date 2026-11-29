import './browser-git-globals';
import { redactDiagnostic } from '../../packages/diagnostics/src';
import * as git from 'isomorphic-git';
import type { FsClient, HttpClient } from 'isomorphic-git';
import {
  ZERO_OID,
  gitDigest,
  gitLimits,
  gitOid,
  gitPath,
  gitProposalRef,
  gitUrl,
  fromBase64,
  toBase64,
  type GitEditResult,
  type GitProposalPushResult,
  type GitSnapshot,
  type GitView,
} from './browser-git-contract';

export type GitPushExpectation = {
  oldOid: string;
  newOid?: string;
  ref?: string;
};

/** Portable engine: browser worker uses IndexedDB; tests use real native Git fixtures. */
export class BrowserGit {
  private dir = '/repo';
  constructor(
    private fs: FsClient,
    private pfs: any,
    private progress: (text: string) => void = () => {},
  ) {}
  private options() {
    return { fs: this.fs, dir: this.dir };
  }
  private async metadata(): Promise<{ head: string; revision: string }> {
    return JSON.parse(await this.pfs.readFile('/location.json', { encoding: 'utf8' }));
  }
  private async mkdir(path: string) {
    let dir = '';
    for (const part of path.split('/').filter(Boolean)) {
      dir += '/' + part;
      try {
        await this.pfs.mkdir(dir);
      } catch (e) {
        if ((e as any).code !== 'EEXIST') throw e;
      }
    }
  }
  private async root() {
    try {
      await this.metadata();
    } catch (e) {
      if ((e as any).code === 'ENOENT') throw new Error('Create a browser copy first.');
      throw e;
    }
  }
  private async files() {
    const found: string[] = [];
    let total = 0;
    const walk = async (dir: string) => {
      for (const name of await this.pfs.readdir(dir)) {
        if (dir === this.dir && name === '.git') continue;
        const path = dir + '/' + name;
        const stat = await this.pfs.lstat(path);
        if (stat.isSymbolicLink())
          throw new Error('Browser Git experiment does not support source symlinks.');
        if (stat.isDirectory()) await walk(path);
        else {
          const relative = gitPath(path.slice(this.dir.length + 1));
          found.push(relative);
          total += stat.size;
          if (found.length > gitLimits.files || total > gitLimits.bytes)
            throw new Error('Browser source exceeds 1,024 files or 40 MiB.');
        }
      }
    };
    await walk(this.dir);
    return found.sort();
  }
  private async headBlobs(head: string): Promise<Map<string, string>> {
    const blobs = new Map<string, string>();
    const walk = async (oid: string, prefix = '') => {
      const { tree } = await git.readTree({ ...this.options(), oid });
      for (const entry of tree) {
        const path = prefix + entry.path;
        if (entry.type === 'tree') await walk(entry.oid, path + '/');
        else if (entry.type === 'blob') blobs.set(path, entry.oid);
      }
    };
    const { commit } = await git.readCommit({ ...this.options(), oid: head });
    await walk(commit.tree);
    return blobs;
  }
  async view(): Promise<GitView> {
    await this.root();
    const meta = await this.metadata();
    const head = await git.resolveRef({ ...this.options(), ref: 'HEAD' });
    const files = await this.files();
    // Compare exact Git blob hashes directly against HEAD so same-second,
    // same-byte-length edits are never missed by 1-second mtime stat caching.
    const committed = await this.headBlobs(head);
    const present = new Set(files);
    const changes: { path: string; status: string }[] = [];
    for (const path of files) {
      const expectedOid = committed.get(path);
      if (!expectedOid) {
        changes.push({ path, status: 'added' });
        continue;
      }
      const bytes: Uint8Array = await this.pfs.readFile(this.dir + '/' + path);
      const { oid } = await git.hashBlob({ object: bytes });
      if (oid !== expectedOid) changes.push({ path, status: 'modified' });
    }
    for (const path of committed.keys()) {
      if (!present.has(path)) changes.push({ path, status: 'deleted' });
    }
    changes.sort((a, b) => a.path.localeCompare(b.path));
    return {
      head,
      base: meta.head,
      revision: meta.revision,
      files,
      changes,
      log: (await git.log({ ...this.options(), depth: 25 })).map((e) => ({
        oid: e.oid,
        message: e.commit.message.trim(),
      })),
    };
  }
  async listFiles(prefix?: string): Promise<string[]> {
    await this.root();
    const all = await this.files();
    if (!prefix) return all;
    const normalized = gitPath(prefix.replace(/\/+$/, ''));
    return all.filter((path) => path === normalized || path.startsWith(normalized + '/'));
  }
  async read(path: string) {
    await this.root();
    const bytes: Uint8Array = await this.pfs.readFile(this.dir + '/' + gitPath(path));
    if (bytes.length > gitLimits.editBytes || bytes.includes(0))
      throw new Error('Editor supports text files up to 256 KiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  async readFile(path: string) {
    return this.read(path);
  }
  async readBytes(path: string): Promise<Uint8Array> {
    await this.root();
    const safePath = gitPath(path);
    const bytes: Uint8Array = await this.pfs.readFile(this.dir + '/' + safePath);
    if (bytes.length > gitLimits.bytes)
      throw new Error('Browser source exceeds 1,024 files or 40 MiB.');
    return new Uint8Array(bytes);
  }
  async readAllFiles(): Promise<Record<string, string>> {
    await this.root();
    const all = await this.files();
    const out: Record<string, string> = {};
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const path of all) {
      const bytes: Uint8Array = await this.pfs.readFile(this.dir + '/' + path);
      if (bytes.includes(0)) continue;
      try {
        out[path] = decoder.decode(bytes);
      } catch {
        // Non-UTF-8 binary asset; callers can read it with readBytes().
      }
    }
    return out;
  }
  async diff(path: string) {
    await this.root();
    gitPath(path);
    const head = await git.resolveRef({ ...this.options(), ref: 'HEAD' });
    let before = '',
      after = '';
    try {
      const { blob } = await git.readBlob({ ...this.options(), oid: head, filepath: path });
      if (blob.length > gitLimits.editBytes || blob.includes(0))
        throw new Error('Diff supports text files up to 256 KiB.');
      before = new TextDecoder('utf-8', { fatal: true }).decode(blob);
    } catch (e) {
      if ((e as any).code !== 'NotFoundError') throw e;
    }
    try {
      after = await this.read(path);
    } catch (e) {
      if ((e as any).code !== 'ENOENT') throw e;
    }
    return { path, before, after };
  }
  async write(path: string, text: string, expected: string) {
    await this.root();
    const current = await this.read(path);
    if (current !== expected)
      throw new Error('This file changed in another tab. Reload it before saving.');
    if (new TextEncoder().encode(text).length > gitLimits.editBytes)
      throw new Error('Text file exceeds 256 KiB.');
    await this.pfs.writeFile(this.dir + '/' + gitPath(path), text);
    return this.view();
  }
  async writeFile(path: string, text: string, expected?: string): Promise<GitView> {
    await this.root();
    const safePath = gitPath(path);
    const encoded = new TextEncoder().encode(text);
    if (encoded.length > gitLimits.editBytes || encoded.includes(0))
      throw new Error('Text file exceeds 256 KiB or contains binary NUL bytes.');
    let existed = false;
    try {
      const stat = await this.pfs.lstat(this.dir + '/' + safePath);
      if (stat.isSymbolicLink() || stat.isDirectory())
        throw new Error('Choose a regular source file path.');
      existed = true;
    } catch (e) {
      if ((e as any).code !== 'ENOENT') throw e;
    }
    if (expected !== undefined) {
      const current = existed ? await this.read(safePath) : '';
      if (current !== expected)
        throw new Error('This file changed in another tab. Reload it before saving.');
    }
    const existingFiles = await this.files();
    let totalBytes = encoded.length;
    for (const file of existingFiles) {
      if (file === safePath) continue;
      const stat = await this.pfs.lstat(this.dir + '/' + file);
      totalBytes += stat.size;
    }
    const nextCount = existed ? existingFiles.length : existingFiles.length + 1;
    if (nextCount > gitLimits.files || totalBytes > gitLimits.bytes)
      throw new Error('Browser source exceeds 1,024 files or 40 MiB.');
    const parent = safePath.split('/').slice(0, -1).join('/');
    if (parent) await this.mkdir(this.dir + '/' + parent);
    await this.pfs.writeFile(this.dir + '/' + safePath, encoded);
    return this.view();
  }
  async editFile(
    path: string,
    oldText: string,
    newText: string,
    options: { replaceAll?: boolean } = {},
  ): Promise<GitEditResult> {
    await this.root();
    const safePath = gitPath(path);
    if (!oldText) throw new Error('Target text to replace must not be empty.');
    const current = await this.read(safePath);
    const parts = current.split(oldText);
    const count = parts.length - 1;
    if (count === 0) throw new Error(`Target text was not found in ${safePath}.`);
    if (!options.replaceAll && count > 1)
      throw new Error(
        `Target text matched ${count} times in ${safePath}. Provide more surrounding context or enable replaceAll.`,
      );
    const updated = options.replaceAll
      ? parts.join(newText)
      : current.replace(oldText, () => newText);
    const view = await this.writeFile(safePath, updated, current);
    return { view, replacements: options.replaceAll ? count : 1 };
  }
  async deleteFile(path: string): Promise<GitView> {
    await this.root();
    const safePath = gitPath(path);
    const full = this.dir + '/' + safePath;
    let stat: any;
    try {
      stat = await this.pfs.lstat(full);
    } catch (e) {
      if ((e as any).code === 'ENOENT') throw new Error(`File not found: ${safePath}.`);
      throw e;
    }
    if (stat.isSymbolicLink() || stat.isDirectory())
      throw new Error(`Cannot delete non-file path: ${safePath}.`);
    await this.pfs.unlink(full);
    const segments = safePath.split('/').slice(0, -1);
    while (segments.length) {
      const dir = this.dir + '/' + segments.join('/');
      try {
        const entries = await this.pfs.readdir(dir);
        if (entries.length) break;
        await this.pfs.rmdir(dir);
      } catch {
        break;
      }
      segments.pop();
    }
    return this.view();
  }
  async rootCommit(): Promise<string> {
    await this.root();
    const head = await git.resolveRef({ ...this.options(), ref: 'HEAD' });
    const seen = new Set<string>();
    const roots = new Set<string>();
    const stack = [head];
    while (stack.length) {
      const oid = stack.pop()!;
      if (seen.has(oid)) continue;
      seen.add(oid);
      if (seen.size > 10000) throw new Error('Browser repository history exceeds 10,000 commits.');
      const { commit } = await git.readCommit({ ...this.options(), oid });
      if (!commit.parent.length) roots.add(oid);
      else for (const parent of commit.parent) stack.push(parent);
    }
    if (roots.size !== 1)
      throw new Error('Source publication requires a SHA-1 repository with one root commit.');
    return [...roots][0];
  }
  async mergeBase(oidA: string, oidB: string): Promise<string | null> {
    await this.root();
    const bases = await git.findMergeBase({
      ...this.options(),
      oids: [gitOid(oidA), gitOid(oidB)],
    });
    return bases[0] ?? null;
  }
  async commit(message: string, expected: string) {
    const state = await this.view();
    if (state.head !== expected)
      throw new Error('Browser HEAD changed in another tab. Reload before committing.');
    if (!message.trim() || message.length > 200)
      throw new Error('Give the checkpoint a short description.');
    if (!state.changes.length) throw new Error('No browser changes to checkpoint.');
    for (const { path, status } of state.changes) {
      gitPath(path);
      if (status === 'deleted') await git.remove({ ...this.options(), filepath: path });
      else await git.add({ ...this.options(), filepath: path, force: true });
    }
    await git.commit({
      ...this.options(),
      message,
      author: { name: 'Studio browser checkpoint', email: 'browser@napplet.invalid' },
    });
    return this.view();
  }
  private async assertReplace(revision: string) {
    try {
      const state = await this.view();
      if (state.revision === revision) return false;
      const files = [];
      for (const path of state.files)
        files.push({ path, data: toBase64(await this.pfs.readFile(this.dir + '/' + path)) });
      const unchanged =
        state.revision.startsWith('clone:') || state.revision.startsWith('seed:')
          ? !state.changes.length
          : (await gitDigest(JSON.stringify({ head: state.head, files }))) === state.revision;
      if (state.head !== state.base || !unchanged)
        throw new Error(
          'Browser work differs from Studio. Export your browser copy before replacing it; no files were overwritten.',
        );
    } catch (e) {
      if ((e as any).code !== 'ENOENT' && (e as Error).message !== 'Create a browser copy first.')
        throw e;
    }
    return true;
  }
  /** Seed a fresh starter repository directly in browser storage without a server round-trip. */
  async seed(
    files: Record<string, string>,
    options: { message?: string; force?: boolean } = {},
  ): Promise<GitView> {
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) throw new Error('Starter project must contain at least one source file.');
    if (entries.length > gitLimits.files)
      throw new Error('Browser source exceeds 1,024 files or 40 MiB.');
    const message = (options.message ?? 'Initialize napplet in Browser Studio').trim();
    if (!message || message.length > 200)
      throw new Error('Give the initial commit a short description.');
    const encoder = new TextEncoder();
    const seen = new Set<string>();
    let total = 0;
    const prepared = entries.map(([path, text]) => {
      const safePath = gitPath(path);
      if (seen.has(safePath)) throw new Error('Duplicate source path.');
      seen.add(safePath);
      const bytes = encoder.encode(text);
      if (bytes.includes(0)) throw new Error('Starter files must be valid UTF-8 text.');
      total += bytes.length;
      return { path: safePath, bytes };
    });
    if (total > gitLimits.bytes)
      throw new Error('Browser source exceeds 1,024 files or 40 MiB.');
    if (!options.force) await this.assertReplace('seed:pending');
    const previous = this.dir;
    this.dir = '/stage-' + crypto.randomUUID();
    try {
      await this.mkdir(this.dir);
      await git.init({ ...this.options(), defaultBranch: 'main' });
      this.progress('Seeding browser starter repository…');
      for (const file of prepared) {
        const parent = file.path.split('/').slice(0, -1).join('/');
        if (parent) await this.mkdir(this.dir + '/' + parent);
        await this.pfs.writeFile(this.dir + '/' + file.path, file.bytes);
        await git.add({ ...this.options(), filepath: file.path, force: true });
      }
      const head = await git.commit({
        ...this.options(),
        message,
        author: { name: 'Browser Studio', email: 'browser@napplet.invalid' },
      });
      await this.validateTree(head);
      await this.promote(previous, head, 'seed:' + head);
    } catch (e) {
      await this.remove(this.dir);
      this.dir = previous;
      throw e;
    }
    return this.view();
  }
  private async validateTree(ref: string) {
    let files = 0,
      total = 0;
    const walk = async (oid: string, prefix = '') => {
      const { tree } = await git.readTree({ ...this.options(), oid });
      for (const entry of tree) {
        const path = gitPath(prefix + entry.path);
        if (entry.type === 'tree') {
          await walk(entry.oid, path + '/');
          continue;
        }
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
          throw new Error(
            'Browser Git supports regular source files only (no submodules or links).',
          );
        const { blob } = await git.readBlob({ ...this.options(), oid: entry.oid });
        total += blob.length;
        if (++files > gitLimits.files || total > gitLimits.bytes)
          throw new Error('Browser checkout exceeds its source limits.');
      }
    };
    const commit = await git.readCommit({ ...this.options(), oid: ref });
    await walk(commit.commit.tree);
  }
  async import(snapshot: GitSnapshot) {
    gitOid(snapshot.head);
    if (!/^[a-f0-9]{64}$/.test(snapshot.revision) || snapshot.files.length > gitLimits.files)
      throw new Error('Invalid Studio Git snapshot.');
    if (
      (await gitDigest(JSON.stringify({ head: snapshot.head, files: snapshot.files }))) !==
      snapshot.revision
    )
      throw new Error('Studio snapshot hash mismatch.');
    const paths = new Set<string>();
    let total = 0;
    const files = snapshot.files.map((f) => {
      gitPath(f.path);
      if (paths.has(f.path)) throw new Error('Duplicate source path.');
      paths.add(f.path);
      const bytes = fromBase64(f.data, gitLimits.bytes);
      total += bytes.length;
      return { ...f, bytes };
    });
    if (total > gitLimits.bytes) throw new Error('Browser source exceeds 40 MiB.');
    if (!(await this.assertReplace(snapshot.revision))) return this.view();
    // Stage in a fresh directory so bad objects or interrupted import cannot replace a good copy.
    const previous = this.dir;
    this.dir = '/stage-' + crypto.randomUUID();
    try {
      await this.mkdir(this.dir);
      await git.init({ ...this.options(), defaultBranch: 'main' });
      const pack = fromBase64(snapshot.pack, gitLimits.packBytes);
      await this.mkdir(this.dir + '/.git/objects/pack');
      await this.pfs.writeFile(this.dir + '/.git/objects/pack/import.pack', pack);
      this.progress('Indexing Git history in this browser…');
      await git.indexPack({ ...this.options(), filepath: '.git/objects/pack/import.pack' });
      await this.validateTree(snapshot.head);
      await git.writeRef({
        ...this.options(),
        ref: 'refs/heads/main',
        value: snapshot.head,
        force: true,
      });
      await git.checkout({ ...this.options(), ref: 'main', force: true });
      for (const path of await this.files())
        if (!paths.has(path)) await this.pfs.unlink(this.dir + '/' + path);
      for (const f of files) {
        await this.mkdir(this.dir + '/' + f.path.split('/').slice(0, -1).join('/'));
        await this.pfs.writeFile(this.dir + '/' + f.path, f.bytes);
      }
      await this.promote(previous, snapshot.head, snapshot.revision);
    } catch (e) {
      await this.remove(this.dir);
      this.dir = previous;
      throw e;
    }
    return this.view();
  }
  private async remove(dir: string) {
    try {
      for (const name of await this.pfs.readdir(dir)) {
        const path = dir + '/' + name;
        const s = await this.pfs.lstat(path);
        if (s.isDirectory()) await this.remove(path);
        else await this.pfs.unlink(path);
      }
      await this.pfs.rmdir(dir);
    } catch (e) {
      if ((e as any).code !== 'ENOENT') throw e;
    }
  }
  private async promote(previous: string, head: string, revision: string) {
    // Switch an external pointer only after the complete staging tree exists. Old copies remain recoverable.
    await this.pfs.writeFile(
      '/location-next.json',
      JSON.stringify({ dir: this.dir, head, revision, previous }),
    );
    await this.pfs.rename('/location-next.json', '/location.json');
  }
  async open() {
    let previous = '';
    try {
      const saved = JSON.parse(await this.pfs.readFile('/location.json', { encoding: 'utf8' }));
      this.dir = saved.dir;
      previous = saved.previous;
      if (!/^\/stage-[a-f0-9-]{36}$/.test(this.dir))
        throw new Error('Invalid browser repository location.');
    } catch (e) {
      if ((e as any).code !== 'ENOENT') throw e;
    }
    // Keep one prior completed copy; collect interrupted/older staging trees under the worker lock.
    for (const name of await this.pfs.readdir('/')) {
      const path = '/' + name;
      if (/^stage-[a-f0-9-]{36}$/.test(name) && path !== this.dir && path !== previous)
        await this.remove(path);
    }
  }
  async clone(url: string, commit: string) {
    url = gitUrl(url);
    gitOid(commit);
    if (!(await this.assertReplace('clone:' + commit))) return this.view();
    const previous = this.dir;
    this.dir = '/stage-' + crypto.randomUUID();
    try {
      await this.mkdir(this.dir);
      await git.clone({
        ...this.options(),
        http: boundedGitHttp(url),
        url,
        ref: 'main',
        singleBranch: true,
        noTags: true,
        noCheckout: true,
        onProgress: (e) => this.progress(`${e.phase}: ${e.loaded}`),
      });
      const remote = await git.resolveRef({ ...this.options(), ref: 'refs/remotes/origin/main' });
      if (remote !== commit)
        throw new Error(
          'GRASP main does not match the selected source revision. Refresh its signed state.',
        );
      await this.validateTree(commit);
      await git.checkout({ ...this.options(), ref: 'main' });
      await this.promote(previous, commit, 'clone:' + commit);
    } catch (e) {
      await this.remove(this.dir);
      this.dir = previous;
      throw e;
    }
    return this.view();
  }
  async export() {
    const state = await this.view();
    const files = [];
    for (const path of state.files)
      files.push({ path, data: toBase64(await this.pfs.readFile(this.dir + '/' + path)) });
    // Preserve reachable imported history and browser checkpoints, without Git configuration.
    const seen = new Set<string>();
    const walk = async (oid: string) => {
      if (seen.has(oid)) return;
      seen.add(oid);
      if (seen.size > 10000) throw new Error('Browser export exceeds 10,000 Git objects.');
      const obj = await git.readObject({ ...this.options(), oid });
      if (obj.type === 'commit') {
        const c = await git.readCommit({ ...this.options(), oid });
        await walk(c.commit.tree);
        for (const parent of c.commit.parent) await walk(parent);
      } else if (obj.type === 'tree') {
        for (const e of (await git.readTree({ ...this.options(), oid })).tree) await walk(e.oid);
      }
    };
    await walk(state.head);
    const { packfile } = await git.packObjects({ ...this.options(), oids: [...seen] });
    if (!packfile || packfile.length > gitLimits.packBytes)
      throw new Error('Browser Git pack exceeds 40 MiB.');
    return {
      head: state.head,
      files,
      pack: toBase64(packfile),
      revision: await gitDigest(JSON.stringify({ head: state.head, files })),
    } satisfies GitSnapshot;
  }
  /** Push `refs/heads/main` with strict old-OID safety and post-push read-back verification. */
  async push(url: string, expected: string) {
    const state = await this.view();
    if (state.changes.length) throw new Error('Checkpoint browser changes before pushing.');
    url = gitUrl(url);
    gitOid(expected);
    const expectation: GitPushExpectation = {
      oldOid: expected,
      newOid: state.head,
      ref: 'refs/heads/main',
    };
    const http = boundedGitHttp(url, expectation);
    const refs = await git.listServerRefs({ http, url, protocolVersion: 1 });
    const remoteMain = refs.find((r) => r.ref === 'refs/heads/main')?.oid ?? ZERO_OID;
    if (remoteMain !== expected)
      throw new Error('GRASP main changed; refusing to overwrite another revision.');
    const pushed = await git.push({
      ...this.options(),
      http,
      url,
      ref: 'main',
      remoteRef: 'refs/heads/main',
      force: false,
      onPrePush: async ({ remoteRef }) =>
        remoteRef.ref === 'refs/heads/main' && remoteRef.oid === expected,
    });
    if (!pushed.ok)
      throw new Error(
        `GRASP rejected the Git push: ${redactDiagnostic(pushed.error ?? 'Ref update rejected', 800)}`,
      );
    const after = await git.listServerRefs({ http: boundedGitHttp(url), url, protocolVersion: 1 });
    if (after.find((r) => r.ref === 'refs/heads/main')?.oid !== state.head)
      throw new Error(
        'Push returned without confirming the exact commit. Check GRASP state before retrying.',
      );
    return state.head;
  }
  /** Push an immutable forkless GRASP-01 proposal ref (`refs/nostr/<event-id>`) and verify read-back. */
  async pushProposalRef(
    url: string,
    eventId: string,
    expectedCommit?: string,
  ): Promise<GitProposalPushResult> {
    const state = await this.view();
    if (state.changes.length) throw new Error('Checkpoint browser changes before pushing.');
    url = gitUrl(url);
    const remoteRef = gitProposalRef(eventId);
    if (expectedCommit !== undefined && gitOid(expectedCommit) !== state.head)
      throw new Error(
        'Browser HEAD changed after signing the proposal. Reload or prepare a new revision.',
      );
    const refs = await git.listServerRefs({ http: boundedGitHttp(url), url, protocolVersion: 1 });
    const existing = refs.find((r) => r.ref === remoteRef);
    if (existing?.oid === state.head) {
      return { ref: remoteRef, commit: state.head, alreadyHosted: true };
    }
    if (existing && existing.oid !== state.head)
      throw new Error(
        `Proposal ref ${remoteRef} already points to a different commit; refusing to overwrite an immutable proposal ref.`,
      );
    const expectation: GitPushExpectation = {
      oldOid: ZERO_OID,
      newOid: state.head,
      ref: remoteRef,
    };
    const http = boundedGitHttp(url, expectation);
    const pushed = await git.push({
      ...this.options(),
      http,
      url,
      ref: 'main',
      remoteRef,
      force: false,
      onPrePush: async ({ remoteRef: advertised }) =>
        advertised.ref === remoteRef && advertised.oid === ZERO_OID,
    });
    if (!pushed.ok)
      throw new Error(
        `GRASP rejected the proposal push: ${redactDiagnostic(pushed.error ?? 'Ref update rejected', 800)}`,
      );
    const after = await git.listServerRefs({ http: boundedGitHttp(url), url, protocolVersion: 1 });
    if (after.find((r) => r.ref === remoteRef)?.oid !== state.head)
      throw new Error(
        `Push returned without confirming ${remoteRef} at ${state.head}. Check GRASP state before retrying.`,
      );
    return { ref: remoteRef, commit: state.head, alreadyHosted: false };
  }
}

/** Validate the exact single-ref update pkt-line sent to git-receive-pack before transmitting bytes. */
export function verifyReceivePackCommand(body: Uint8Array, expectation: GitPushExpectation) {
  if (body.length < 4 + 40 + 1 + 40 + 1 + 4)
    throw new Error('Malformed Git push command; refusing to send.');
  const lenHex = new TextDecoder().decode(body.subarray(0, 4));
  if (!/^[0-9a-f]{4}$/i.test(lenHex))
    throw new Error('Malformed Git push pkt-line length; refusing to send.');
  const pktLen = Number.parseInt(lenHex, 16);
  if (pktLen < 4 + 40 + 1 + 40 + 1 || pktLen + 4 > body.length)
    throw new Error('Invalid Git push pkt-line framing; refusing to send.');
  const line = new TextDecoder().decode(body.subarray(4, pktLen));
  const commandPart = line.split('\0')[0].replace(/\r?\n$/, '');
  const match = /^([a-f0-9]{40}) ([a-f0-9]{40}) ([^\s\x00-\x1f]+)$/.exec(commandPart);
  if (!match) throw new Error('Malformed Git ref update command; refusing to send.');
  const [, oldOid, newOid, ref] = match;
  if (oldOid !== expectation.oldOid)
    throw new Error('GRASP changed during push negotiation; retry after fetching.');
  if (expectation.newOid && newOid !== expectation.newOid)
    throw new Error('Git push commit mismatch during negotiation; refusing to send.');
  if (expectation.ref && ref !== expectation.ref)
    throw new Error(`Git attempted to update unexpected ref ${ref}; refusing to send.`);
  const flush = new TextDecoder().decode(body.subarray(pktLen, pktLen + 4));
  if (flush !== '0000')
    throw new Error('Git attempted multiple ref updates in one push; refusing to send.');
}

/** Exact Git endpoint, no credentials/redirects/proxy; bounded requests and responses. */
export function boundedGitHttp(
  target: string,
  expected?: string | GitPushExpectation,
  fetcher: typeof fetch = fetch,
): HttpClient {
  target = gitUrl(target);
  const expectation: GitPushExpectation | undefined =
    typeof expected === 'string' ? { oldOid: gitOid(expected) } : expected;
  if (expectation) {
    gitOid(expectation.oldOid);
    if (expectation.newOid) gitOid(expectation.newOid);
  }
  return {
    async request(input) {
      const u = new URL(input.url),
        base = new URL(target);
      if (
        u.origin !== base.origin ||
        ![
          base.pathname + '/info/refs',
          base.pathname + '/git-upload-pack',
          base.pathname + '/git-receive-pack',
        ].includes(u.pathname)
      )
        throw new Error('Git attempted an unexpected endpoint.');
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (input.body)
        for await (const chunk of input.body) {
          size += chunk.length;
          if (size > gitLimits.packBytes) throw new Error('Git upload exceeds 40 MiB.');
          chunks.push(chunk);
        }
      const body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.length;
      }
      if (expectation && u.pathname.endsWith('/git-receive-pack')) {
        // Compare the exact old/new OID and ref in the update command, not merely an earlier advertisement.
        verifyReceivePackCommand(body, expectation);
      }
      const headers = new Headers(input.headers);
      headers.delete('user-agent');
      headers.delete('content-length');
      headers.delete('accept-encoding');
      let response: Response;
      try {
        response = await fetcher(u, {
          method: input.method,
          headers,
          body: input.method === 'POST' ? body : undefined,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(60000),
        });
      } catch (error) {
        if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
          throw error;
        throw new Error(
          `Git request to ${u.origin}${u.pathname} was blocked (CORS or network error). If this Git host lacks CORS support, export your browser backup and push with soyLI.`,
        );
      }
      if (!response.ok)
        throw new Error(
          `Git HTTP ${response.status} at ${u.pathname}. Check the repository and CORS policy.`,
        );
      const reader = response.body?.getReader();
      let received = 0;
      async function* stream() {
        if (!reader) return;
        try {
          while (true) {
            const item = await reader.read();
            if (item.done) break;
            received += item.value.length;
            if (received > gitLimits.packBytes) throw new Error('Git response exceeds 40 MiB.');
            yield item.value;
          }
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
      }
      return {
        url: response.url,
        method: input.method,
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: stream(),
      };
    },
  };
}

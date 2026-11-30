import { expect, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { matchFilters, type Filter, type NostrEvent } from 'nostr-tools';
import { PrivateKeySigner } from 'applesauce-signers/signers/private-key-signer';
import { NostrConnectProvider } from 'applesauce-signers/signers/nostr-connect-provider';
import { RelayPool } from 'applesauce-relay';
import { bunkerCredential, openCredential, pairCredential, websiteKinds } from './signer';
import { BrowserIdentity } from '../../../apps/web/src/lib/browser-identity';
import { browserConnectionName } from '../../../apps/web/src/lib/connection-name';

async function environment() {
  const sockets = new Map<ServerWebSocket<unknown>, Map<string, Filter[]>>();
  const events: NostrEvent[] = [];
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response('WebSocket required', { status: 400 }),
    websocket: {
      open(socket) {
        sockets.set(socket, new Map());
      },
      close(socket) {
        sockets.delete(socket);
      },
      message(socket, raw) {
        const [method, value, ...filters] = JSON.parse(String(raw));
        if (method === 'REQ') {
          sockets.get(socket)!.set(value, filters);
          for (const event of events)
            if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', value, event]));
          socket.send(JSON.stringify(['EOSE', value]));
        } else if (method === 'CLOSE') sockets.get(socket)!.delete(value);
        else if (method === 'EVENT') {
          events.push(value);
          socket.send(JSON.stringify(['OK', value.id, true, '']));
          for (const [peer, subscriptions] of sockets)
            for (const [id, filters] of subscriptions)
              if (matchFilters(filters, value)) peer.send(JSON.stringify(['EVENT', id, value]));
        }
      },
    },
  });
  const url = `ws://127.0.0.1:${relay.port}`;
  const pool = new RelayPool();
  const creator = new PrivateKeySigner();
  const transport = new PrivateKeySigner();
  const provider = new NostrConnectProvider({
    upstream: creator,
    signer: transport,
    relays: [url],
    bunkerSecret: 'test-pairing-secret',
    pool,
  });
  await provider.start();
  return {
    relay,
    url,
    creator,
    transport,
    provider,
    events,
    pool,
    sockets,
    async close() {
      await provider.stop();
      pool.close();
      relay.stop(true);
    },
  };
}

test('browser pairing and bunker connect carry device labels; reconnect keeps the public connection suffix', async () => {
  const e = await environment();
  const desktop = new BrowserIdentity('local', undefined, (key) =>
    browserConnectionName(key, { userAgent: 'Firefox/143.0' }),
  );
  const mobile = new BrowserIdentity('local', undefined, (key) =>
    browserConnectionName(key, { userAgent: 'iPhone Mobile Safari/604.1' }),
  );
  try {
    const uris: string[] = [];
    for (const identity of [desktop, mobile]) {
      await e.provider.stop();
      e.provider.bunkerSecret = undefined;
      await e.provider.start();
      await identity.pair([e.url], async (uri) => {
        uris.push(uri);
        await e.provider.handleNostrConnectURI(uri);
      });
    }
    const names = uris.map((uri) => new URL(uri).searchParams.get('name'));
    expect(names[0]).toMatch(/^napplet\.soy · Firefox · Desktop · [a-f0-9]{8}$/);
    expect(names[1]).toMatch(/^napplet\.soy · Safari · Mobile · [a-f0-9]{8}$/);
    expect(names[0]).not.toBe(names[1]);
    expect(names[0]).toContain(new URL(uris[0]).hostname.slice(0, 8));
    await e.provider.stop();
    e.provider.client = new URL(uris[0]).hostname;
    await e.provider.start();
    const saved = desktop.accounts.active!.id;
    await desktop.useSession(saved);
    const target = await e.transport.getPublicKey();
    const connects = async () => {
      const requests = [];
      for (const event of e.events.filter((ev) =>
        ev.tags.some((t) => t[0] === 'p' && t[1] === target),
      )) {
        const request = JSON.parse(await e.transport.nip44!.decrypt(event.pubkey, event.content));
        if (request.method === 'connect') requests.push({ event, request });
      }
      return requests;
    };
    const reopened = (await connects()).at(-1)!;
    expect(JSON.parse(reopened.request.params[3])).toEqual({
      name: names[0],
      url: 'https://napplet.soy',
    });
    expect(reopened.event.pubkey).toBe(new URL(uris[0]).hostname);
    await e.provider.stop();
    await e.provider.start();
    await desktop.bunker(await e.provider.getBunkerURI());
    const pasted = (await connects()).at(-1)!;
    expect(JSON.parse(pasted.request.params[3]).name).toBe(
      browserConnectionName(pasted.event.pubkey, { userAgent: 'Firefox/143.0' }),
    );
    expect(pasted.request.params[2]).toContain('sign_event:7');
    expect(pasted.event.content).not.toContain('Firefox');
    const creator = await e.creator.getPublicKey();
    expect(
      (await desktop.sign(creator, { kind: 7, created_at: 1, tags: [], content: '+' })).pubkey,
    ).toBe(creator);
  } finally {
    await desktop.disconnect();
    await mobile.disconnect();
    await e.close();
  }
}, 15000);

test('remote denial, changed events and timeout fail closed without exposing provider errors or retaining sockets', async () => {
  const e = await environment();
  try {
    const credential = bunkerCredential(await e.provider.getBunkerURI(), 'local');
    let signer = await openCredential(credential, 'local', { timeoutMs: 1500 });
    e.provider.onSignEvent = () => false;
    await expect(
      signer.signEvent({ kind: 30617, created_at: 1, content: '', tags: [] }),
    ).rejects.toMatchObject({ code: 'SIGNER_REFUSED' });
    await signer.close();
    e.provider.onSignEvent = () => true;
    const upstream = e.creator.signEvent.bind(e.creator);
    e.creator.signEvent = (template) => upstream({ ...template, content: 'modified by signer' });
    signer = await openCredential(credential, 'local', { timeoutMs: 1500 });
    await expect(
      signer.signEvent({ kind: 30618, created_at: 1, content: '', tags: [] }),
    ).rejects.toMatchObject({ code: 'SIGNER_CHANGED_EVENT' });
    await signer.close();
    await e.provider.stop();
    await expect(openCredential(credential, 'local', { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'SIGNER_TIMEOUT',
    });
    await expect(
      openCredential(credential, 'local', { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ code: 'SIGNER_CLOSED' });
  } finally {
    await e.close();
  }
}, 10000);

test('local signer profile rejects public relay destinations before connecting', async () => {
  const key = 'a'.repeat(64);
  for (const url of [
    'wss://relay.example',
    'ws://localhost',
    'ws://127.0.0.1.evil.example',
    'ws://name:password@127.0.0.1',
  ])
    expect(() =>
      bunkerCredential(`bunker://${key}?relay=${encodeURIComponent(url)}`, 'local'),
    ).toThrow();
  expect(() =>
    bunkerCredential(`bunker://${key}?relay=${encodeURIComponent('ws://127.0.0.1')}`, 'public'),
  ).toThrow();
  await expect(
    pairCredential(['wss://not-local.example'], 'local', { onPairing: () => {} }),
  ).rejects.toMatchObject({ code: 'INVALID_RELAY' });
});

test('bunker links preserve four through eight distinct WSS relay hints', () => {
  for (const count of [4, 8]) {
    const url = new URL(`bunker://${'a'.repeat(64)}`);
    const relays = Array.from({ length: count }, (_, i) => `wss://signer-${i}.example.com/`);
    for (const relay of relays) url.searchParams.append('relay', relay);
    url.searchParams.set('secret', 'synthetic-pairing-secret');
    expect(bunkerCredential(url.href, 'public').relays).toEqual(relays);
  }
});

test('browser identity scopes signatures, reconnects the same user, cancels pairing and rejects stale signatures after a switch', async () => {
  const e = await environment();
  const identity = new BrowserIdentity('local');
  try {
    const template = { kind: 7, created_at: 1, tags: [], content: '+' };
    await identity.bunker(await e.provider.getBunkerURI());
    const creator = await e.creator.getPublicKey();
    expect(identity.state.pubkey).toBe(creator);
    for (const kind of websiteKinds)
      expect((await identity.sign(creator, { ...template, kind })).pubkey).toBe(creator);
    await expect(identity.sign(creator, { ...template, kind: 9999 })).rejects.toThrow(
      'permissions',
    );
    e.provider.onSignEvent = () => false;
    await expect(identity.sign(creator, template)).rejects.toThrow('still selected');
    expect(identity.state).toMatchObject({ pubkey: creator, reconnect: true });
    e.provider.onSignEvent = () => true;
    await identity.reconnect();
    expect(identity.state.pubkey).toBe(creator);
    let release!: (value: boolean) => void;
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    e.provider.onSignEvent = () => {
      requested();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const signing = identity.sign(creator, template);
    const rejected = signing.then(
      () => null,
      (error) => error,
    );
    await started;
    const replacement = new PrivateKeySigner();
    await identity.importKey(Buffer.from(replacement.key).toString('hex'));
    release(true);
    expect((await rejected)?.message).toContain('Signing did not complete');
    expect(identity.state.pubkey).toBe(await replacement.getPublicKey());
    await expect(identity.sign(creator, template)).rejects.toThrow('correct account');
    const pairing = identity.pair([e.url], () => {
      identity.cancel();
    });
    await expect(pairing).rejects.toThrow();
    expect(identity.state.pubkey).toBe(await replacement.getPublicKey());
    identity.disconnect();
    expect(identity.state).toMatchObject({ pubkey: null, method: null, reconnect: false });
  } finally {
    identity.disconnect();
    await e.close();
  }
}, 15000);

test('shell wallet self-encryption works with local and remote accounts and refuses an account switch', async () => {
  const e = await environment(),
    identity = new BrowserIdentity('local');
  try {
    await identity.importKey('03'.repeat(32));
    const local = identity.state.pubkey!;
    const value = await identity.walletCrypt(local, 'encrypt', 'wallet recovery only');
    expect(value).not.toContain('wallet recovery');
    expect(await identity.walletCrypt(local, 'decrypt', value)).toBe('wallet recovery only');
    await identity.bunker(await e.provider.getBunkerURI());
    const remote = identity.state.pubkey!;
    const encrypted = await identity.walletCrypt(remote, 'encrypt', 'remote wallet');
    expect(await identity.walletCrypt(remote, 'decrypt', encrypted)).toBe('remote wallet');
    await expect(identity.walletCrypt(local, 'decrypt', value)).rejects.toThrow('account');
    identity.disconnect();
    await expect(identity.walletCrypt(remote, 'decrypt', encrypted)).rejects.toThrow('account');
  } finally {
    identity.disconnect();
    await e.close();
  }
}, 15000);

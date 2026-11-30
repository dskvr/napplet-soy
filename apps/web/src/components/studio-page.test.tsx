import { expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PrivateKeySigner } from 'applesauce-signers/signers/private-key-signer';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { verifiedEvent } from '../../../../packages/protocol/src';
import {
  BrowserLlmKeyStore,
  resolveBrowserStudioSigner,
  validateLlmEndpoint,
  type BrowserStudioAccount,
  type BrowserStudioPreviewProps,
} from '../../../studio/browser-studio';
import type { StudioClient } from '../../../studio/local-client';
import { studioRoute } from '../../../studio/navigation';
import {
  browserStudioDefaultsFromNetwork,
  hasExplicitStudioMode,
  readSavedStudioMode,
  resolveStudioMode,
  saveStudioMode,
  STUDIO_MODE_STORAGE_KEY,
  studioModeHref,
} from '../lib/studio-mode';
import { StudioPageView, type StudioPageAccount } from './studio-page-view';

async function renderInRouter(element: React.ReactElement, initialEntry = '/studio') {
  const root = createRootRoute({
    component: () => element,
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

function guestAccount(overrides: Partial<StudioPageAccount> = {}): StudioPageAccount {
  return {
    pubkey: null,
    currentPubkey: () => null,
    connect: async () => {},
    sign: async () => {
      throw new Error('Guest mode must not sign without explicit user action.');
    },
    ...overrides,
  };
}

function stubHostedClient(spy: { apiCalls: number; subscribeCalls: number }): StudioClient {
  return {
    mode: 'hosted',
    api: async () => {
      spy.apiCalls++;
      return { projects: [], model: '' } as any;
    },
    url: (path) => `https://napplet.soy/api/studio/${path}`,
    token: () => 'a'.repeat(64),
    subscribe: () => {
      spy.subscribeCalls++;
      return () => {};
    },
    media: async () => new Blob(),
    upload: async () => ({}) as any,
  };
}

test('studio mode resolution prioritizes explicit query params, hosted draft UUIDs, and remix source links, defaulting to browser', () => {
  const uuid = '0602a60b-df41-4600-aed5-84bd70529892';
  const remixUrl = `https://napplet.soy/studio/create?source=${encodeURIComponent('https://napplet.soy/r/' + 'a'.repeat(64))}&title=Remix+of+App`;

  // Default on /studio and /studio/create (without source) is zero-server browser mode.
  expect(resolveStudioMode(new URL('https://napplet.soy/studio'))).toBe('browser');
  expect(resolveStudioMode(new URL('https://napplet.soy/studio/create'))).toBe('browser');
  expect(hasExplicitStudioMode(new URL('https://napplet.soy/studio'))).toBe(false);
  expect(hasExplicitStudioMode(new URL('https://napplet.soy/studio/create'))).toBe(false);

  // Saved preference applies when URL does not explicitly pin a mode.
  expect(resolveStudioMode(new URL('https://napplet.soy/studio'), 'hosted')).toBe('hosted');
  expect(resolveStudioMode(new URL('https://napplet.soy/studio/create'), 'hosted')).toBe('hosted');
  expect(resolveStudioMode(new URL('https://napplet.soy/studio'), 'invalid')).toBe('browser');

  // Explicit ?mode= always overrides saved preference and route defaults.
  expect(resolveStudioMode(new URL('https://napplet.soy/studio?mode=browser'), 'hosted')).toBe(
    'browser',
  );
  expect(resolveStudioMode(new URL('https://napplet.soy/studio?mode=hosted'), 'browser')).toBe(
    'hosted',
  );
  expect(hasExplicitStudioMode(new URL('https://napplet.soy/studio?mode=hosted'))).toBe(true);

  // Existing "Remix in browser" deep links (/studio/create?source=...) default to hosted so ?source= is preserved,
  // unless ?mode=browser is explicitly requested.
  expect(resolveStudioMode(new URL(remixUrl), 'browser')).toBe('hosted');
  expect(hasExplicitStudioMode(new URL(remixUrl))).toBe(true);
  expect(resolveStudioMode(new URL(`${remixUrl}&mode=browser`), 'hosted')).toBe('browser');

  // Direct Hosted Studio draft links default to hosted unless overridden with ?mode=browser.
  expect(resolveStudioMode(new URL(`https://napplet.soy/studio/${uuid}`), 'browser')).toBe(
    'hosted',
  );
  expect(hasExplicitStudioMode(new URL(`https://napplet.soy/studio/${uuid}`))).toBe(true);
  expect(
    resolveStudioMode(new URL(`https://napplet.soy/studio/${uuid}?mode=browser`), 'hosted'),
  ).toBe('browser');

  // URL switching preserves /studio/create remix query params and drops Hosted UUIDs when going to Browser Studio.
  expect(studioModeHref('/studio', 'hosted')).toBe('/studio?mode=hosted');
  expect(
    studioModeHref(
      '/studio/create?source=https%3A%2F%2Fnapplet.soy%2Fr%2Fa&title=Remix',
      'hosted',
    ),
  ).toBe('/studio/create?source=https%3A%2F%2Fnapplet.soy%2Fr%2Fa&title=Remix&mode=hosted');
  expect(studioModeHref(`/studio/${uuid}`, 'browser')).toBe('/studio?mode=browser');
  expect(studioModeHref(`/studio/${uuid}`, 'hosted')).toBe(`/studio/${uuid}?mode=hosted`);

  // Persistence helpers round-trip cleanly.
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  expect(readSavedStudioMode(mockStorage)).toBeNull();
  saveStudioMode('hosted', mockStorage);
  expect(store.get(STUDIO_MODE_STORAGE_KEY)).toBe('hosted');
  expect(readSavedStudioMode(mockStorage)).toBe('hosted');
  saveStudioMode('browser', mockStorage);
  expect(readSavedStudioMode(mockStorage)).toBe('browser');
});

test('guest Browser Studio renders zero-server workspace with configured Blossom/relays and native NIP-5D preview handoff without Hosted Studio login', async () => {
  const spy = { apiCalls: 0, subscribeCalls: 0 };
  const observedPreviewProps: BrowserStudioPreviewProps[] = [];
  const defaults = browserStudioDefaultsFromNetwork(
    {
      relays: ['wss://relay.custom.example', 'wss://mirror.custom.example'],
      blossom: ['https://blossom.custom.example', 'https://blossom-backup.example'],
    },
    { siteOrigin: 'https://napplet.soy', local: false },
  );

  function SpyNativePreview(props: BrowserStudioPreviewProps) {
    observedPreviewProps.push(props);
    return (
      <div
        className="studio-original-preview"
        data-browser-studio-player="native-nip5d"
        data-relays={props.relays.join(',')}
        data-blossom={props.blossomServers.join(',')}
      >
        Local NIP-5D preview · {props.title}
      </div>
    );
  }

  const html = await renderInRouter(
    <StudioPageView
      mode="browser"
      onSelectMode={() => {}}
      route={studioRoute(new URL('https://napplet.soy/studio'))}
      navigate={() => {}}
      account={guestAccount()}
      browserDefaults={defaults}
      client={undefined}
      mounted={true}
      isDev={false}
      reconnect={() => {}}
      openConnections={() => {}}
      BrowserPreview={SpyNativePreview}
    />,
    '/studio',
  );

  // Top-level accessible mode switcher marks Browser Studio active without aria-controls.
  expect(html).toContain('role="tablist"');
  expect(html).toContain('aria-label="Studio mode"');
  expect(html).toContain('Browser Studio');
  expect(html).toContain('Zero-server');
  expect(html).toContain('Hosted Studio');
  expect(html).toContain('Server');
  expect(html).toContain('data-studio-mode="browser"');
  expect(html).not.toContain('aria-controls=');

  // Guest Browser Studio mounts directly with zero Hosted Studio login wall.
  expect(html).toContain('Zero-Server · Local IndexedDB');
  expect(html).toContain(
    'Guest mode: editing, compiling, and previewing work without signing in.',
  );
  expect(html).toContain('Connect Nostr account');
  expect(html).not.toContain('Connect your Nostr account to open your private server drafts');

  // Configured Blossom and relay settings are wired into both Browser Studio forms and preview host.
  expect(html).toContain('wss://relay.custom.example');
  expect(html).toContain('https://blossom.custom.example');
  expect(html).toContain('data-browser-studio-player="native-nip5d"');
  expect(observedPreviewProps).toHaveLength(1);
  expect(observedPreviewProps[0].relays).toEqual([
    'wss://relay.custom.example',
    'wss://mirror.custom.example',
  ]);
  expect(observedPreviewProps[0].blossomServers).toEqual([
    'https://blossom.custom.example',
    'https://blossom-backup.example',
  ]);
  expect(observedPreviewProps[0].workspaceId).toBe('default');

  // BYOK LLM privacy boundary stays explicit and local.
  expect(html).toContain('never sent to napplet.soy servers');
  expect(spy.apiCalls).toBe(0);
  expect(spy.subscribeCalls).toBe(0);

  // Even when a signed-in lazy Hosted Studio client exists, Browser Studio mode never contacts it.
  const signedInClient = stubHostedClient(spy);
  const signedInBrowserHtml = await renderInRouter(
    <StudioPageView
      mode="browser"
      onSelectMode={() => {}}
      route={studioRoute(new URL('https://napplet.soy/studio?mode=browser'))}
      navigate={() => {}}
      account={guestAccount({ pubkey: 'a'.repeat(64), currentPubkey: () => 'a'.repeat(64) })}
      browserDefaults={defaults}
      client={signedInClient}
      mounted={true}
      isDev={false}
      reconnect={() => {}}
      openConnections={() => {}}
      BrowserPreview={SpyNativePreview}
    />,
    '/studio?mode=browser',
  );
  expect(signedInBrowserHtml).toContain('Signing with connected Nostr account aaaaaaaa…aaaaaa.');
  expect(spy.apiCalls).toBe(0);
  expect(spy.subscribeCalls).toBe(0);
});

test('Hosted Studio mode shows guest sign-in gate with Browser Studio switch-back, and renders StudioApp when connected', async () => {
  const defaults = browserStudioDefaultsFromNetwork({
    relays: ['wss://relay.napplet.soy'],
    blossom: ['https://blossom.napplet.soy'],
  });

  // Guest in Hosted Studio mode sees connect-account gate + switch-back without losing switcher.
  const guestHostedHtml = await renderInRouter(
    <StudioPageView
      mode="hosted"
      onSelectMode={() => {}}
      route={studioRoute(new URL('https://napplet.soy/studio?mode=hosted'))}
      navigate={() => {}}
      account={guestAccount()}
      browserDefaults={defaults}
      client={undefined}
      mounted={true}
      isDev={false}
      reconnect={() => {}}
      openConnections={() => {}}
    />,
    '/studio?mode=hosted',
  );
  expect(guestHostedHtml).toContain('data-studio-mode="hosted"');
  expect(guestHostedHtml).toContain('Connect account');
  expect(guestHostedHtml).toContain('Use Browser Studio without signing in');
  expect(guestHostedHtml).not.toContain('Zero-Server · Local IndexedDB');

  // Client initialization error surfaces cleanly with retry and Browser Studio escape hatch.
  const errorHostedHtml = await renderInRouter(
    <StudioPageView
      mode="hosted"
      onSelectMode={() => {}}
      route={studioRoute(new URL('https://napplet.soy/studio?mode=hosted'))}
      navigate={() => {}}
      account={guestAccount({ pubkey: 'b'.repeat(64), currentPubkey: () => 'b'.repeat(64) })}
      browserDefaults={defaults}
      client={undefined}
      clientError="Hosted Studio requires a canonical HTTPS origin."
      mounted={true}
      isDev={false}
      reconnect={() => {}}
      openConnections={() => {}}
    />,
    '/studio?mode=hosted',
  );
  expect(errorHostedHtml).toContain('Hosted Studio unavailable');
  expect(errorHostedHtml).toContain('Hosted Studio requires a canonical HTTPS origin.');
  expect(errorHostedHtml).toContain('Retry Hosted Studio');

  // Local dev mode without local server still offers Browser Studio switch-back cleanly.
  const localDevHtml = await renderInRouter(
    <StudioPageView
      mode="hosted"
      onSelectMode={() => {}}
      route={studioRoute(new URL('http://127.0.0.1:3000/studio?mode=hosted'))}
      navigate={() => {}}
      account={guestAccount()}
      browserDefaults={defaults}
      client={undefined}
      mounted={true}
      isDev={true}
      reconnect={() => {}}
      openConnections={() => {}}
    />,
    '/studio?mode=hosted',
  );
  expect(localDevHtml).toContain('bun run studio');
  expect(localDevHtml).toContain('Switch to Browser Studio (zero-server)');

  // Signed-in Hosted Studio with active NIP-98 HTTPS+SSE client renders StudioApp cleanly.
  const spy = { apiCalls: 0, subscribeCalls: 0 };
  const hostedClient = stubHostedClient(spy);
  const connectedHostedHtml = await renderInRouter(
    <StudioPageView
      mode="hosted"
      onSelectMode={() => {}}
      route={studioRoute(new URL('https://napplet.soy/studio/create?mode=hosted'))}
      navigate={() => {}}
      account={guestAccount({ pubkey: 'c'.repeat(64), currentPubkey: () => 'c'.repeat(64) })}
      browserDefaults={defaults}
      client={hostedClient}
      mounted={true}
      isDev={false}
      reconnect={() => {}}
      openConnections={() => {}}
    />,
    '/studio/create?mode=hosted',
  );
  expect(connectedHostedHtml).toContain('data-studio-mode="hosted"');
  expect(connectedHostedHtml).toContain('studio-surface');
  expect(connectedHostedHtml).toContain('Private server workspace');
  expect(connectedHostedHtml).toContain('isolated server containers');
});

test('Browser Studio account signer handoff connects on demand, verifies EventTemplate -> NostrEvent, and guards account changes', async () => {
  const pk = new PrivateKeySigner();
  const pubkey = await pk.getPublicKey();
  let activePubkey: string | null = null;
  const order: string[] = [];

  // 1. Guest without account closes modal before opening shell connect menu and gives actionable guidance.
  const disconnectedAccount: BrowserStudioAccount = {
    pubkey: null,
    currentPubkey: () => activePubkey,
    connect: async () => {
      order.push('connect');
    },
    sign: async (_key, template) => verifiedEvent(await pk.signEvent(template)),
  };
  await expect(
    resolveBrowserStudioSigner(disconnectedAccount, {
      beforeConnect: () => order.push('close-dialog'),
    }),
  ).rejects.toThrow('Choose or connect your Nostr account');
  expect(order).toEqual(['close-dialog', 'connect']);

  // 2. When connect() establishes an account inline, handoff reads live currentPubkey() and signs exact templates.
  order.length = 0;
  const connectingAccount: BrowserStudioAccount = {
    pubkey: null,
    currentPubkey: () => activePubkey,
    connect: async () => {
      order.push('connect');
      activePubkey = pubkey;
    },
    sign: async (key, template) => {
      expect(key).toBe(pubkey);
      return verifiedEvent(await pk.signEvent(template));
    },
  };
  const signer = await resolveBrowserStudioSigner(connectingAccount, {
    beforeConnect: () => order.push('close-dialog'),
  });
  expect(order).toEqual(['close-dialog', 'connect']);
  expect(signer.pubkey).toBe(pubkey);

  // Every Browser Studio signing kind (Blossom 24242, NIP-34 30617/30618/1618/1619, NIP-5D 35129/15129) passes.
  for (const kind of [24242, 30617, 30618, 35129, 15129, 1618, 1619]) {
    const signed = await signer.signEvent({
      kind,
      created_at: 1_700_000_000,
      tags: [['d', 'demo']],
      content: `kind ${kind}`,
    });
    expect(signed.pubkey).toBe(pubkey);
    expect(signed.kind).toBe(kind);
    expect(signed.sig).toMatch(/^[a-f0-9]{128}$/);
  }

  // Disallowed event kinds are rejected before reaching the shell signer.
  await expect(
    signer.signEvent({
      kind: 4,
      created_at: 1_700_000_000,
      tags: [],
      content: 'blocked',
    }),
  ).rejects.toThrow();

  // Tampered event content returned by a misbehaving signer is rejected before returning.
  const tamperingSigner = await resolveBrowserStudioSigner({
    pubkey,
    currentPubkey: () => pubkey,
    connect: async () => {},
    sign: async (_key, template) =>
      verifiedEvent(await pk.signEvent({ ...template, content: 'tampered' })),
  });
  await expect(
    tamperingSigner.signEvent({
      kind: 35129,
      created_at: 1_700_000_000,
      tags: [['d', 'demo']],
      content: 'original',
    }),
  ).rejects.toThrow('does not match');

  // Wrong-account signature returned by a misbehaving signer is rejected.
  const otherPk = new PrivateKeySigner();
  const wrongAccountSigner = await resolveBrowserStudioSigner({
    pubkey,
    currentPubkey: () => pubkey,
    connect: async () => {},
    sign: async (_key, template) => verifiedEvent(await otherPk.signEvent(template)),
  });
  await expect(
    wrongAccountSigner.signEvent({
      kind: 35129,
      created_at: 1_700_000_000,
      tags: [['d', 'demo']],
      content: 'original',
    }),
  ).rejects.toThrow('does not match');

  // Switching the active shell account mid-sign invalidates the result immediately.
  let midSignPubkey: string | null = pubkey;
  const midSignSwitchSigner = await resolveBrowserStudioSigner({
    pubkey,
    currentPubkey: () => midSignPubkey,
    connect: async () => {},
    sign: async (_key, template) => {
      const ev = verifiedEvent(await pk.signEvent(template));
      midSignPubkey = 'e'.repeat(64);
      return ev;
    },
  });
  await expect(
    midSignSwitchSigner.signEvent({
      kind: 35129,
      created_at: 1_700_000_000,
      tags: [['d', 'demo']],
      content: 'original',
    }),
  ).rejects.toThrow('changed during signing');

  // Switching the active shell account before signing invalidates the pinned signer immediately.
  activePubkey = 'f'.repeat(64);
  await expect(
    signer.signEvent({
      kind: 35129,
      created_at: 1_700_000_000,
      tags: [],
      content: 'switched',
    }),
  ).rejects.toThrow('account changed');

  // BYOK LLM keys stay strictly browser-local and refuse napplet.soy / hosting site origin.
  const keyStore = new BrowserLlmKeyStore();
  expect(keyStore.get().storageMode).toBe('memory');
  expect(() =>
    validateLlmEndpoint(
      'https://napplet.soy/api/studio/inference',
      'openai-compatible',
      'https://napplet.soy',
    ),
  ).toThrow('never sends your LLM API key to napplet.soy');
  expect(() =>
    validateLlmEndpoint(
      'https://custom.shell.example/api',
      'openai-compatible',
      'https://custom.shell.example',
    ),
  ).toThrow('refuses to send your LLM API key to the hosting website origin');
});

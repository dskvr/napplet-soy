import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { encodeAddress, NAPPLET_KIND, SNAPSHOT_KIND, sha256 } from '@soytec/protocol';
import {
  CATALOG_SSR_CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  SERVICE_CONTRACTS_VERSION,
} from '@soytec/service-contracts/version';
import { publicNapplet } from '@soytec/service-contracts/public-model';
import {
  CATALOG_SSR_ROUTES,
  CatalogReadError,
  createCatalogReadClient,
} from '@soytec/service-contracts/ssr';
import { catalogReadClient } from './catalog-client';
import soyliRelease from './soyli-release.json';

const webRoot = resolve(import.meta.dir, '../..');
const ssrServerEntry = resolve(webRoot, 'dist/server/server.js');

const secret = generateSecretKey();
const pubkey = getPublicKey(secret);
const npub = nip19.npubEncode(pubkey);

const artifactBytes = new TextEncoder().encode(
  '<!doctype html><html><head><title>Orbit Synth</title></head><body><h1>Orbit Synth</h1></body></html>',
);

let artifactHash = '';
let manifest!: ReturnType<typeof finalizeEvent>;
let snapshot!: ReturnType<typeof finalizeEvent>;
let naddr = '';
let permalink = '';
let catalogServer: ReturnType<typeof Bun.serve> | undefined;
let catalogOrigin = '';
let ssrApp: { fetch(request: Request): Promise<Response> };
let originalCatalogUrl: string | undefined;
const recordedRequests: Array<{ method: string; path: string; contractVersion: string | null }> =
  [];

beforeAll(async () => {
  originalCatalogUrl = process.env.SPACE_CATALOG_URL;
  artifactHash = await sha256(artifactBytes);
  manifest = finalizeEvent(
    {
      kind: NAPPLET_KIND,
      created_at: 1_750_000_000,
      content: 'A stateless SSR verification synth.',
      tags: [
        ['d', 'orbit-synth'],
        ['title', 'Orbit Synth'],
        ['x', artifactHash],
        ['t', 'music'],
        ['server', 'https://blossom.napplet.soy'],
        ['license', 'MIT'],
      ],
    },
    secret,
  );
  snapshot = finalizeEvent(
    {
      kind: SNAPSHOT_KIND,
      created_at: 1_750_000_000,
      content: 'A stateless SSR verification synth.',
      tags: [
        ['title', 'Orbit Synth'],
        ['x', artifactHash],
        ['t', 'music'],
        ['server', 'https://blossom.napplet.soy'],
        ['license', 'MIT'],
      ],
    },
    secret,
  );
  naddr = encodeAddress({ kind: NAPPLET_KIND, pubkey, identifier: 'orbit-synth' });
  permalink = `orbit-synth-${manifest.id.slice(0, 12)}`;

  const publicEntry = {
    ...(await publicNapplet(manifest, ['wss://relay.napplet.soy'])),
    creator: 'Ada Orbit',
    availability: 'ready' as const,
    bytes: artifactBytes.byteLength,
    permalink,
  };
  const snapshotEntry = {
    ...(await publicNapplet(snapshot, ['wss://relay.napplet.soy'])),
    creator: 'Ada Orbit',
    availability: 'ready' as const,
    bytes: artifactBytes.byteLength,
  };

  const siteOrigin = 'https://napplet.soy';
  const catalogStatus = {
    index: { enabled: true, stale: false, count: 1, relays: ['wss://relay.napplet.soy'] },
    publicdev: false,
    publicCount: 1,
    fetchedAt: 1_750_000_050_000,
    stale: false,
    relays: ['wss://relay.napplet.soy'],
    rejected: 0,
  };

  const ssrHeaders = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    [CONTRACT_VERSION_HEADER]: String(CATALOG_SSR_CONTRACT_VERSION),
  };

  catalogServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      recordedRequests.push({
        method: request.method,
        path: url.pathname,
        contractVersion: request.headers.get(CONTRACT_VERSION_HEADER),
      });

      const version = request.headers.get(CONTRACT_VERSION_HEADER);
      if (version !== null && version !== String(CATALOG_SSR_CONTRACT_VERSION)) {
        return Response.json(
          { error: 'Contract mismatch', code: 'CONTRACT_VERSION_MISMATCH' },
          { status: 426, headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.contract && request.method === 'GET') {
        return Response.json(
          {
            service: 'catalog-api',
            contractVersion: CATALOG_SSR_CONTRACT_VERSION,
            minSupportedVersion: CATALOG_SSR_CONTRACT_VERSION,
            packageVersion: SERVICE_CONTRACTS_VERSION,
            release: 'test-fixture',
            capabilities: [
              'browse-gallery',
              'gallery',
              'featured',
              'napplet',
              'discovered-napplet',
              'publication',
              'publication-link',
              'creator-names',
              'source',
              'readme',
              'profile',
              'client-policy',
            ],
          },
          { headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.clientPolicy && request.method === 'GET') {
        return Response.json(
          {
            siteOrigin,
            relays: ['wss://relay.napplet.soy'],
            blossom: ['https://blossom.napplet.soy'],
            rules: [],
            featured: [],
          },
          { headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.browseGallery && request.method === 'POST') {
        return Response.json(
          {
            napplets: [publicEntry],
            page: 1,
            pages: 1,
            matches: 1,
            total: 1,
            topics: [{ topic: 'music', count: 1 }],
            discovery: {
              archetypes: [],
              intents: [],
              requiredDomains: [],
              optionalDomains: [],
            },
            unavailableCount: 0,
            featured: [publicEntry],
            status: catalogStatus,
          },
          { headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.featured && request.method === 'GET') {
        return Response.json({ entries: [publicEntry] }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.discoveredNapplet && request.method === 'POST') {
        const body = (await request.json()) as { type: string; naddr?: string; id?: string };
        if (body.type === 'address' && body.naddr === naddr) {
          return Response.json(
            {
              napplet: { ...publicEntry, relays: ['wss://relay.napplet.soy'], siteOrigin },
              discovery: null,
            },
            { headers: ssrHeaders },
          );
        }
        if (body.type === 'snapshot' && body.id === snapshot.id) {
          return Response.json(
            {
              napplet: { ...snapshotEntry, relays: ['wss://relay.napplet.soy'], siteOrigin },
              discovery: null,
            },
            { headers: ssrHeaders },
          );
        }
        return Response.json({ napplet: null, discovery: null }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.napplet && request.method === 'POST') {
        const body = (await request.json()) as { type: string; naddr?: string; id?: string };
        if (body.type === 'address' && body.naddr === naddr) {
          return Response.json(
            { napplet: { ...publicEntry, relays: ['wss://relay.napplet.soy'], siteOrigin } },
            { headers: ssrHeaders },
          );
        }
        if (body.type === 'snapshot' && body.id === snapshot.id) {
          return Response.json(
            { napplet: { ...snapshotEntry, relays: ['wss://relay.napplet.soy'], siteOrigin } },
            { headers: ssrHeaders },
          );
        }
        return Response.json({ napplet: null }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.publication && request.method === 'POST') {
        const body = (await request.json()) as { permalink: string };
        return Response.json(
          {
            napplet:
              body.permalink === permalink
                ? { ...publicEntry, relays: ['wss://relay.napplet.soy'], siteOrigin }
                : null,
          },
          { headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.publicationLink && request.method === 'POST') {
        const body = (await request.json()) as { naddr: string };
        return Response.json(
          { permalink: body.naddr === naddr ? permalink : null },
          { headers: ssrHeaders },
        );
      }

      if (url.pathname === CATALOG_SSR_ROUTES.creatorNames && request.method === 'POST') {
        return Response.json({ aliases: [] }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.readme && request.method === 'POST') {
        return Response.json({ readme: null }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.source && request.method === 'POST') {
        return Response.json({ source: null }, { headers: ssrHeaders });
      }

      if (url.pathname === CATALOG_SSR_ROUTES.profile && request.method === 'POST') {
        const body = (await request.json()) as { pubkey: string; page: number; all: boolean };
        if (body.pubkey !== pubkey) {
          return Response.json({ page: null }, { headers: ssrHeaders });
        }
        return Response.json(
          {
            page: {
              profile: {
                pubkey,
                npub,
                eventId: null,
                name: 'Ada Orbit',
                username: 'adaorbit',
                about: 'Building tiny zero-server synths on Nostr.',
                website: 'https://ada.example',
                picture: null,
                banner: null,
                lightning: '',
                nip05: '',
                state: 'ready',
              },
              warning: null,
              relays: ['wss://relay.napplet.soy'],
              entries: [publicEntry],
              total: 1,
              hidden: 0,
              page: body.page,
              pages: 1,
              all: body.all,
              siteOrigin,
            },
          },
          { headers: ssrHeaders },
        );
      }

      return Response.json({ error: 'Not found' }, { status: 404, headers: ssrHeaders });
    },
  });

  catalogOrigin = `http://127.0.0.1:${catalogServer.port}`;
  process.env.SPACE_CATALOG_URL = catalogOrigin;

  if (!existsSync(ssrServerEntry)) {
    const build = Bun.spawnSync(['bun', 'run', 'build'], {
      cwd: webRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (build.exitCode !== 0) {
      throw new Error(`apps/web build failed: ${build.stderr.toString()}`);
    }
  }
  const imported = (await import(ssrServerEntry)) as {
    default: { fetch(request: Request): Promise<Response> };
  };
  ssrApp = imported.default;
}, 30_000);

afterAll(() => {
  catalogServer?.stop(true);
  if (originalCatalogUrl === undefined) delete process.env.SPACE_CATALOG_URL;
  else process.env.SPACE_CATALOG_URL = originalCatalogUrl;
});

test('stateless web health endpoint reports web status and probes upstream catalog handshake', async () => {
  const probed = await ssrApp.fetch(new Request('http://127.0.0.1:3000/api/health'));
  expect(probed.status).toBe(200);
  const body = (await probed.json()) as {
    status: string;
    service: string;
    stateless: boolean;
    contractVersion: number;
    catalog?: { status: string; service?: string; contractVersion?: number; release?: string };
  };
  expect(body.status).toBe('ok');
  expect(body.service).toBe('napplet-web');
  expect(body.stateless).toBe(true);
  expect(body.contractVersion).toBe(CATALOG_SSR_CONTRACT_VERSION);
  expect(body.catalog).toEqual({
    status: 'ok',
    service: 'catalog-api',
    contractVersion: CATALOG_SSR_CONTRACT_VERSION,
    release: 'test-fixture',
  });
  expect('url' in (body.catalog ?? {})).toBe(false);

  const fast = await ssrApp.fetch(new Request('http://127.0.0.1:3000/api/health?probe=0'));
  expect(fast.status).toBe(200);
  const fastBody = (await fast.json()) as { catalog?: unknown };
  expect(fastBody.catalog).toBeUndefined();
});

/** Full value of a copyable Nostr identifier, read from its code element's title. */
function identifier(html: string, label: 'naddr' | 'nevent'): string | null {
  const match = html.match(new RegExp(`<code[^>]*title="([^"]+)"[^>]*data-testid="napplet-${label}"`));
  return match?.[1] ?? null;
}

test('stateless SSR renders catalog (/), detail (/n, /r, /a), profile (/p), /create, and /studio over loopback CatalogReadClient', async () => {
  recordedRequests.length = 0;

  const fetchSsr = async (path: string) => {
    let res = await ssrApp.fetch(new Request(`http://127.0.0.1:3000${path}`));
    if (res.status === 307 || res.status === 308) {
      const location = res.headers.get('location');
      expect(location).toBeTruthy();
      res = await ssrApp.fetch(new Request(new URL(location!, 'http://127.0.0.1:3000')));
    }
    return res;
  };

  const home = await fetchSsr('/');
  expect(home.status).toBe(200);
  const homeHtml = await home.text();
  expect(homeHtml).toContain('Orbit Synth');
  expect(homeHtml).toContain('A stateless SSR verification synth.');

  const detail = await fetchSsr(`/n/${naddr}`);
  expect(detail.status).toBe(200);
  const detailHtml = await detail.text();
  expect(detailHtml).toContain('Orbit Synth');
  expect(detailHtml).toContain(`/api/og/${manifest.id}`);
  // Detail pages render the copyable naddr and the nevent of the release shown.
  const detailNaddr = nip19.decode(identifier(detailHtml, 'naddr')!);
  expect(detailNaddr.type).toBe('naddr');
  expect(detailNaddr.data).toMatchObject({ kind: NAPPLET_KIND, pubkey, identifier: 'orbit-synth' });
  const detailNevent = nip19.decode(identifier(detailHtml, 'nevent')!);
  expect(detailNevent.type).toBe('nevent');
  expect(detailNevent.data).toMatchObject({ author: pubkey });

  const snapshotRes = await fetchSsr(`/r/${snapshot.id}`);
  expect(snapshotRes.status).toBe(200);
  const snapshotHtml = await snapshotRes.text();
  expect(snapshotHtml).toContain('Orbit Synth');
  // A pinned release has no moving address; only its own event is offered.
  expect(identifier(snapshotHtml, 'naddr')).toBeNull();
  const snapshotNevent = nip19.decode(identifier(snapshotHtml, 'nevent')!);
  expect(snapshotNevent.data).toMatchObject({ id: snapshot.id, author: pubkey });

  const publicationRes = await fetchSsr(`/a/${permalink}`);
  expect(publicationRes.status).toBe(200);
  expect(await publicationRes.text()).toContain('Orbit Synth');

  const profileRes = await fetchSsr(`/p/${npub}`);
  expect(profileRes.status).toBe(200);
  const profileHtml = await profileRes.text();
  expect(profileHtml).toContain('Ada Orbit');
  expect(profileHtml).toContain('Building tiny zero-server synths on Nostr.');
  expect(profileHtml).toContain('Orbit Synth');

  const createRes = await fetchSsr('/create');
  expect(createRes.status).toBe(200);
  const createHtml = await createRes.text();
  expect(createHtml).toContain('https://github.com/soytec/soyli/releases/download/soyli-v0.36.0/');
  expect(createHtml).not.toContain('github.com/soytec/napplet-soy/releases');

  const studioRes = await fetchSsr('/studio');
  expect(studioRes.status).toBe(200);

  // Confirm every loopback SSR request sent the expected contract version header.
  expect(recordedRequests.length).toBeGreaterThanOrEqual(7);
  for (const req of recordedRequests) {
    expect(req.contractVersion).toBe(String(CATALOG_SSR_CONTRACT_VERSION));
  }
  expect(recordedRequests.some((r) => r.path === CATALOG_SSR_ROUTES.browseGallery)).toBe(true);
  expect(recordedRequests.some((r) => r.path === CATALOG_SSR_ROUTES.discoveredNapplet)).toBe(true);
  expect(recordedRequests.some((r) => r.path === CATALOG_SSR_ROUTES.publication)).toBe(true);
  expect(recordedRequests.some((r) => r.path === CATALOG_SSR_ROUTES.profile)).toBe(true);
  expect(recordedRequests.some((r) => r.path === CATALOG_SSR_ROUTES.clientPolicy)).toBe(true);
});

test('CatalogReadClient enforces loopback-only origins and fails closed on contract version mismatch', async () => {
  expect(() => createCatalogReadClient({ baseUrl: 'https://catalog.example' })).toThrow(
    CatalogReadError,
  );

  const handshake = await catalogReadClient().handshake();
  expect(handshake.contractVersion).toBe(CATALOG_SSR_CONTRACT_VERSION);

  const badServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return Response.json(
        { error: 'Upgrade required', code: 'CONTRACT_VERSION_MISMATCH' },
        { status: 426, headers: { [CONTRACT_VERSION_HEADER]: '99' } },
      );
    },
  });
  try {
    const mismatchClient = createCatalogReadClient({
      baseUrl: `http://127.0.0.1:${badServer.port}`,
    });
    await expect(mismatchClient.handshake()).rejects.toMatchObject({
      code: 'CONTRACT_VERSION_MISMATCH',
      status: 426,
    });
  } finally {
    badServer.stop(true);
  }
});

test('production server.ts rejects NUL-byte and malformed percent-encoded paths with 400 and never leaks debug pages', async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);

  const child = Bun.spawn(['bun', resolve(webRoot, 'server.ts')], {
    cwd: webRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SPACE_CATALOG_URL: catalogOrigin,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health?probe=0`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await Bun.sleep(100);
    }
    expect(ready).toBe(true);

    const installRes = await fetch(`http://127.0.0.1:${port}/install.sh`);
    expect(installRes.status).toBe(200);
    const installScript = await installRes.text();
    expect(installScript).toContain(`version=${soyliRelease.version}\n`);
    expect(installScript).toContain(
      `base="https://github.com/${soyliRelease.repository}/releases/download/soyli-v$version"`,
    );

    for (const badPath of ['/%00', '/assets/%00foo', '/%ZZ']) {
      const res = await fetch(`http://127.0.0.1:${port}${badPath}`);
      expect(res.status).toBe(400);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const text = await res.text();
      expect(text).toBe('Invalid path');
      expect(text).not.toContain('__bunfallback');
    }
  } finally {
    child.kill();
    await child.exited;
  }
}, 15_000);

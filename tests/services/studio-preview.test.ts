import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { browserEngine } from '../../apps/cli/src/browser';
import { HostedPreviews } from '../../apps/studio/hosting/previews';
import { StudioSessions } from '../../apps/studio/hosting/sessions';
import { ASSET_LOCK } from '../../packages/assets/src';
import { sha256 } from '../../packages/protocol/src';

const PNG_1X1 = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5, 254, 2,
  254, 167, 53, 129, 132, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

test('the native preview host verifies draft HTML and assets over Bearer HTTPS and runs in an opaque-origin sandbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-preview-browser-'));
  let server: ReturnType<typeof Bun.serve> | undefined;
  let previews: HostedPreviews | undefined;
  let browser:
    | Awaited<ReturnType<Awaited<ReturnType<typeof browserEngine>>['chromium']['launch']>>
    | undefined;
  try {
    const certificate = Bun.spawn(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        join(root, 'key.pem'),
        '-out',
        join(root, 'cert.pem'),
      ],
      { stdout: 'ignore', stderr: 'pipe' },
    );
    const certificateError = await new Response(certificate.stderr).text();
    if (await certificate.exited) throw new Error('Test certificate failed: ' + certificateError);
    let previewUrl = '';
    let bearerToken = '';
    const downloads: { path: string; status: number; auth: boolean }[] = [];
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { key: Bun.file(join(root, 'key.pem')), cert: Bun.file(join(root, 'cert.pem')) },
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/')
          return new Response(
            `<!doctype html><div id="stage"></div><script type="module">
              const headers = { Authorization: 'Bearer ' + ${JSON.stringify(bearerToken)} };
              const base = ${JSON.stringify(previewUrl)};
              const rev = await (await fetch(base + 'revision', { headers, cache: 'no-store' })).json();
              const buf = await (await fetch(base + 'artifacts/' + rev.artifactHash, { headers, cache: 'no-store' })).arrayBuffer();
              const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
              if (digest !== rev.artifactHash) throw new Error('Digest mismatch');
              const assetBuf = await (await fetch(base + 'assets/' + rev.assets[0].hash, { headers, cache: 'no-store' })).arrayBuffer();
              window.__assetBytes = assetBuf.byteLength;
              const frame = document.createElement('iframe');
              frame.sandbox = 'allow-scripts';
              frame.srcdoc = new TextDecoder().decode(buf);
              document.getElementById('stage').appendChild(frame);
            </script>`,
            { headers: { 'Content-Type': 'text/html' } },
          );
        if (!path.startsWith('/api/studio/preview/')) return new Response(null, { status: 404 });
        const response = await previews!.fetch(request);
        downloads.push({
          path,
          status: response.status,
          auth: request.headers.has('authorization'),
        });
        return response;
      },
    });
    const origin = server.url.origin;
    const sessions = new StudioSessions(origin, () => true);
    const key = generateSecretKey(),
      owner = getPublicKey(key);
    const body = JSON.stringify({ nonce: crypto.randomUUID() });
    const event = finalizeEvent(
      {
        kind: 27235,
        content: '',
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['u', origin + '/api/studio/session'],
          ['method', 'POST'],
          ['payload', await sha256(body)],
        ],
      },
      key,
    );
    const session = await sessions.authorize(
      'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64'),
      body,
    );
    bearerToken = session.token;
    await mkdir(join(root, 'assets'), { recursive: true });
    const assetHash = await sha256(PNG_1X1);
    const assetPath = `assets/${assetHash}.png`;
    await writeFile(join(root, assetPath), PNG_1X1);
    await writeFile(
      join(root, ASSET_LOCK),
      JSON.stringify({
        version: 1,
        assets: [
          {
            id: 'sprite',
            path: assetPath,
            mime: 'image/png',
            bytes: PNG_1X1.length,
            hash: assetHash,
            storage: 'external',
            license: 'CC0-1.0',
            source: 'test fixture',
          },
        ],
      }),
    );
    await writeFile(
      join(root, 'napplet.json'),
      JSON.stringify({
        title: 'Private playable preview',
        previewId: crypto.randomUUID(),
        entry: 'index.html',
      }),
    );
    await writeFile(
      join(root, 'index.html'),
      `<!doctype html><button>Play</button><output>0</output>
      <script>document.querySelector('button').onclick=()=>document.querySelector('output').textContent='1'</script>`,
    );
    previews = new HostedPreviews(origin, sessions);
    const preview = await previews.open(owner, root);
    previewUrl = preview.url;
    browser = await (await browserEngine()).chromium.launch({ headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(origin);
    await page.waitForSelector('#stage iframe');
    const game = page.frames().find((frame) => frame !== page.mainFrame())!;
    expect(game).toBeDefined();
    await game.getByRole('button', { name: 'Play' }).click();
    expect(await game.locator('output').textContent()).toBe('1');
    expect(await game.evaluate(() => location.origin)).toBe('null');
    expect(await page.evaluate(() => (window as any).__assetBytes)).toBe(PNG_1X1.length);
    expect(downloads.some((d) => d.path.includes('/artifacts/') && d.status === 200 && d.auth)).toBe(
      true,
    );
    expect(downloads.some((d) => d.path.includes('/assets/') && d.status === 200 && d.auth)).toBe(
      true,
    );
    const anonymous = await browser.newContext({ ignoreHTTPSErrors: true });
    expect((await anonymous.request.get(preview.url + 'revision')).status()).toBe(401);
    sessions.revoke(session.id);
    expect(
      await page.evaluate(
        async ([u, t]) =>
          (await fetch(u + 'revision', { headers: { Authorization: 'Bearer ' + t } })).status,
        [previewUrl, bearerToken],
      ),
    ).toBe(401);
  } finally {
    await browser?.close();
    previews?.close();
    server?.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

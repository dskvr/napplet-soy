import { expect, test } from 'bun:test';
import { finalizeEvent } from 'nostr-tools';
import { retainedLifecycleHistory } from './lifecycle';

test('browser revalidates retained lifecycle history accelerator responses', async () => {
  const secret = new Uint8Array(32).fill(4);
  const old = finalizeEvent(
    {
      kind: 35129,
      created_at: 1,
      content: 'Old description',
      tags: [
        ['d', 'app'],
        ['x', 'a'.repeat(64)],
      ],
    },
    secret,
  );
  const oldSnapshot = finalizeEvent(
    { ...old, kind: 5129, tags: old.tags.filter((tag) => tag[0] !== 'd') },
    secret,
  );
  const current = finalizeEvent({ ...old, created_at: 2, content: 'New description' }, secret);
  const snapshot = finalizeEvent(
    { ...current, kind: 5129, tags: current.tags.filter((tag) => tag[0] !== 'd') },
    secret,
  );
  const independent = finalizeEvent({ ...snapshot, content: 'Separate creation' }, secret);

  const body = {
    version: 1,
    address: `35129:${current.pubkey}:app`,
    available: true,
    complete: true,
    manifests: [old, oldSnapshot, current, snapshot],
  };

  const read = await retainedLifecycleHistory(
    current,
    (async () => Response.json(body)) as unknown as typeof fetch,
  );
  expect(read.complete).toBe(true);
  expect(read.manifests).toHaveLength(4);

  const wrongAddress = await retainedLifecycleHistory(
    current,
    (async () =>
      Response.json({
        ...body,
        address: `35129:${current.pubkey}:other`,
      })) as unknown as typeof fetch,
  );
  expect(wrongAddress.manifests).toEqual([]);
  expect(wrongAddress.complete).toBe(false);

  const forged = await retainedLifecycleHistory(
    current,
    (async () =>
      Response.json({
        ...body,
        manifests: [{ ...current, content: 'Forged' }],
      })) as unknown as typeof fetch,
  );
  expect(forged.manifests).toEqual([]);
  expect(forged.complete).toBe(false);

  const unavailable = await retainedLifecycleHistory(
    current,
    (async () => new Response(null, { status: 503 })) as unknown as typeof fetch,
  );
  expect(unavailable.complete).toBe(false);
  expect(unavailable.warnings[0]).toContain('HTTP 503');

  let requested = false;
  const separate = await retainedLifecycleHistory(
    independent,
    (async () => {
      requested = true;
      return Response.json(body);
    }) as unknown as typeof fetch,
  );
  expect(requested).toBe(false);
  expect(separate.manifests).toEqual([]);
});

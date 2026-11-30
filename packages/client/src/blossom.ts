import { verifiedEvent, type SignedEvent } from '@soytec/protocol';

export const BLOSSOM_SPEC = 'b5bd2801d1763aa635fc8fea7a76597e0eb18990';
export const HASH = /^[a-f0-9]{64}$/;
export const MAX_BLOB_BYTES = 50 * 1024 * 1024;
export const CLIENT_TIMEOUTS = { uploadMs: 6 * 60_000, verificationMs: 5 * 60_000, idleMs: 30_000 };

export type BlobDescriptor = {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
};

export type BlossomAction = 'upload' | 'delete' | 'list';

export class BlossomError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function blossomOrigin(input: string, local = false) {
  const url = new URL(input);
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (local ? url.protocol !== 'http:' || !loopback : url.protocol !== 'https:')
  )
    throw new Error(
      local
        ? 'Local Blossom must use a literal loopback HTTP origin.'
        : 'Blossom must use a root HTTPS origin without credentials.',
    );
  return url.origin;
}

function decodeBase64Bytes(input: string): Uint8Array {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** BUD-11 authorization validation (browser-safe; used for client verification and tests). */
export function authorize(
  header: string | null,
  action: BlossomAction,
  domain: string,
  hash?: string,
  now = Math.floor(Date.now() / 1000),
) {
  if (!header || header.length > 16384)
    throw new BlossomError(401, 'A Nostr authorization token is required');
  const match = /^Nostr ([a-zA-Z0-9_+\/-]+={0,2})$/i.exec(header);
  if (!match) throw new BlossomError(401, 'Invalid authorization encoding');
  let event: SignedEvent;
  try {
    const bytes = decodeBase64Bytes(match[1]);
    if (
      bytes.length > 12000 ||
      encodeBase64Url(bytes) !==
        match[1].replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    )
      throw new Error('Non-canonical base64');
    event = verifiedEvent(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    throw new BlossomError(401, 'Invalid signed authorization token');
  }
  const tags = (name: string) => event.tags.filter((t) => t[0] === name);
  const verbs = tags('t');
  const expires = tags('expiration');
  const servers = tags('server');
  const hashes = tags('x');
  if (
    event.kind !== 24242 ||
    !event.content.trim() ||
    event.created_at > now ||
    verbs.length !== 1 ||
    verbs[0].length !== 2 ||
    verbs[0][1] !== action ||
    expires.length !== 1 ||
    expires[0].length !== 2 ||
    !/^\d{1,12}$/.test(expires[0][1]) ||
    Number(expires[0][1]) <= now
  )
    throw new BlossomError(401, 'Authorization action or lifetime is invalid');
  if (
    servers.some(
      (t) =>
        t.length !== 2 || (t[1] !== '[::1]' && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(t[1])),
    ) ||
    (servers.length && !servers.some((t) => t[1] === domain))
  )
    throw new BlossomError(401, 'Authorization is not valid for this server');
  if (
    hashes.some((t) => t.length !== 2 || !HASH.test(t[1])) ||
    (action !== 'list' && (!hash || !hashes.some((t) => t[1] === hash)))
  )
    throw new BlossomError(401, 'Authorization is not valid for this blob');
  return event;
}

export function transferDeadline(options: {
  totalMs: number;
  idleMs?: number;
  signal?: AbortSignal;
  label: string;
}) {
  for (const ms of [options.totalMs, options.idleMs])
    if (ms !== undefined && (!Number.isSafeInteger(ms) || ms <= 0))
      throw new Error('Transfer timeouts must be positive integer milliseconds');
  const controller = new AbortController();
  const total = setTimeout(
    () => controller.abort(new Error(`${options.label} exceeded its overall time limit`)),
    options.totalMs,
  );
  let idle: ReturnType<typeof setTimeout> | undefined;
  const progress = () => {
    clearTimeout(idle);
    if (options.idleMs && !controller.signal.aborted)
      idle = setTimeout(
        () => controller.abort(new Error(`${options.label} stalled: no data received`)),
        options.idleMs,
      );
  };
  const abort = () =>
    controller.abort(options.signal?.reason ?? new Error(`${options.label} cancelled`));
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  progress();
  return {
    signal: controller.signal,
    progress,
    async wait<T>(pending: Promise<T>): Promise<T> {
      let fail!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        fail = () => reject(controller.signal.reason);
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener('abort', fail, { once: true });
      });
      try {
        return await Promise.race([pending, aborted]);
      } finally {
        controller.signal.removeEventListener('abort', fail);
      }
    },
    close() {
      clearTimeout(total);
      clearTimeout(idle);
      options.signal?.removeEventListener('abort', abort);
      controller.abort(new Error(`${options.label} closed`));
    },
  };
}

export type TransferDeadline = ReturnType<typeof transferDeadline>;

export async function readBounded(response: Response, limit: number, deadline?: TransferDeadline) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await (deadline ? deadline.wait(reader.read()) : reader.read());
      deadline?.signal.throwIfAborted();
      if (part.done) break;
      if (part.value.byteLength) deadline?.progress();
      size += part.value.byteLength;
      if (size > limit) throw new Error('Response exceeds byte limit');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

import { nip19, type EventTemplate } from 'nostr-tools';
import {
  blossomOrigin,
  MAX_BLOB_BYTES,
  type BlobDescriptor,
} from '../../../packages/blossom/src/protocol';
import { readBounded } from '../../../packages/blossom/src/client';
import { CLIENT_TIMEOUTS, transferDeadline } from '../../../packages/blossom/src/transfer';
import { ProtocolClient } from '../../../packages/client/src/nostr';
import { DiagnosticError, diagnose, redactDiagnostic } from '../../../packages/diagnostics/src';
import {
  encodeAddress,
  MAX_ARTIFACT_BYTES,
  NAPPLET_KIND,
  sha256,
  verifiedEvent,
  type SignedEvent,
} from '../../../packages/protocol/src';
import { validateManifest } from '../../../packages/protocol/src/manifest';
import { normalizeTopic } from '../../../packages/protocol/src/topics';
import { gitOid, gitUrl, toBase64, ZERO_OID, type GitView } from '../browser-git-contract';

export type BrowserSigner = {
  pubkey: string;
  signEvent(template: EventTemplate): Promise<SignedEvent>;
};

export type BrowserRelayClient = Pick<ProtocolClient, 'publish' | 'query' | 'close'>;

export type BrowserPublishGit = {
  view(): Promise<GitView>;
  rootCommit(): Promise<string>;
  push(url: string, expected: string): Promise<string>;
};

export type BrowserPublishMetadata = {
  identifier: string;
  title: string;
  description: string;
  topics?: string[];
  requires?: string[];
  optionalDomains?: string[];
  remix?: {
    revision?: string;
  };
};

export type BrowserPublishTargets = {
  relay: string;
  blossom: string;
  grasp?: string;
  site?: string;
  mirrors?: string[];
};

export type BrowserPublishResult = {
  manifest: SignedEvent;
  naddr: string;
  artifactHash: string;
  blossomUrl: string;
  url: string;
  sourceUrl?: string;
  sourceCommit?: string;
  mirrorErrors: Record<string, string>;
};

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9-]{0,11}[a-z0-9]$|^[a-z0-9]$/;
const DOMAIN_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Verify that the shell signer returned a valid signature over the exact requested template. */
export async function signExactBrowserEvent(
  signer: BrowserSigner,
  template: EventTemplate,
): Promise<SignedEvent> {
  if (!/^[a-f0-9]{64}$/.test(signer.pubkey)) {
    throw new DiagnosticError('SIGNER_IDENTITY', 'Invalid connected Nostr public key.', {
      operation: 'sign browser event',
    });
  }
  const signed = verifiedEvent(await signer.signEvent(template));
  const expected = JSON.stringify({
    kind: template.kind,
    created_at: template.created_at,
    content: template.content,
    tags: template.tags,
  });
  const actual = JSON.stringify({
    kind: signed.kind,
    created_at: signed.created_at,
    content: signed.content,
    tags: signed.tags,
  });
  if (signed.pubkey !== signer.pubkey || actual !== expected) {
    throw new DiagnosticError(
      'SIGNER_MISMATCH',
      'The signer returned a different event or account than requested.',
      {
        operation: 'sign browser event',
        recovery: 'Reconnect your shell account and retry the signature.',
      },
    );
  }
  return signed;
}

export function graspBrowserUrls(originInput: string, pubkey: string, identifier: string, local = false) {
  const url = new URL(originInput);
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    (local
      ? url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      : url.protocol !== 'https:')
  ) {
    throw new DiagnosticError(
      'GRASP_ORIGIN',
      local
        ? 'Local GRASP must use a root loopback HTTP origin.'
        : 'GRASP must use a root HTTPS origin without credentials.',
      { operation: 'resolve GRASP origin' },
    );
  }
  const npub = nip19.npubEncode(pubkey);
  const relay = `${url.origin.replace(/^http/, 'ws')}/`;
  return {
    origin: url.origin,
    relay,
    clone: gitUrl(`${url.origin}/${npub}/${identifier}.git`),
    portable: `nostr://${npub}/${encodeURIComponent(relay)}/${identifier}`,
  };
}

export function isCorsOrNetworkFailure(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /cors|failed to fetch|networkerror|load failed|blocked \(cors|fetch failed|unable to connect/i.test(
    text,
  );
}

/**
 * Pure browser-safe BUD-11 Blossom uploader with independent SHA-256 read-back verification.
 * Uses Web-standard base64url encoding instead of Node Buffer so it works in every browser.
 */
export async function uploadBrowserBlob(input: {
  origin: string;
  bytes: Uint8Array;
  type: string;
  signer: BrowserSigner;
  local?: boolean;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  timeouts?: Partial<typeof CLIENT_TIMEOUTS>;
}): Promise<{ descriptor: BlobDescriptor; hash: string; created: boolean }> {
  const origin = blossomOrigin(input.origin, input.local);
  if (input.bytes.byteLength === 0) throw new Error('Cannot upload an empty blob.');
  if (input.bytes.byteLength > MAX_BLOB_BYTES) throw new Error('Blob exceeds upload limit.');
  const hash = await sha256(input.bytes);
  const now = Math.floor(Date.now() / 1000);
  const hostname = new URL(origin).hostname;
  const authEvent = await signExactBrowserEvent(input.signer, {
    kind: 24242,
    created_at: now - 1,
    content: `Upload blob ${hash} on ${hostname}`,
    tags: [
      ['t', 'upload'],
      ['expiration', String(now + 300)],
      ['server', hostname],
      ['x', hash],
    ],
  });
  const authorization = `Nostr ${toBase64Url(new TextEncoder().encode(JSON.stringify(authEvent)))}`;
  const fetcher = input.fetcher ?? fetch;
  const timeouts = { ...CLIENT_TIMEOUTS, ...input.timeouts };
  const deadline = transferDeadline({
    totalMs: timeouts.uploadMs,
    signal: input.signal,
    label: 'Blossom upload',
  });
  let response: Response | undefined;
  let descriptor: BlobDescriptor;
  try {
    response = await deadline.wait(
      fetcher(`${origin}/upload`, {
        method: 'PUT',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: deadline.signal,
        headers: {
          Authorization: authorization,
          'Content-Type': input.type,
          'X-SHA-256': hash,
        },
        body: input.bytes as Uint8Array<ArrayBuffer>,
      }),
    );
    if (![200, 201].includes(response.status)) {
      throw new DiagnosticError('BLOSSOM_REFUSED', `Blossom upload refused (${response.status}).`, {
        operation: 'upload Blossom blob',
        target: origin,
        status: response.status,
        detail: response.headers.get('x-reason') ?? undefined,
        recovery: 'Check the Blossom server upload policy, size limit and CORS headers before retrying.',
      });
    }
    const raw = await readBounded(response, 4096, deadline);
    descriptor = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as BlobDescriptor;
    const url = new URL(descriptor.url);
    if (
      descriptor.sha256 !== hash ||
      descriptor.size !== input.bytes.byteLength ||
      typeof descriptor.type !== 'string' ||
      !Number.isSafeInteger(descriptor.uploaded) ||
      descriptor.uploaded < 0 ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !new RegExp(`^/${hash}(?:\\.[a-z0-9]+)?$`, 'i').test(url.pathname) ||
      (url.protocol !== 'https:' &&
        !(
          input.local &&
          url.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(url.hostname)
        ))
    ) {
      throw new Error('Blossom returned an inconsistent blob descriptor.');
    }
  } catch (error) {
    const cause = deadline.signal.aborted ? deadline.signal.reason : error;
    if (cause instanceof DiagnosticError) throw cause;
    throw new DiagnosticError(
      isCorsOrNetworkFailure(cause) ? 'BLOSSOM_CORS_OR_NETWORK' : 'BLOSSOM_UPLOAD',
      isCorsOrNetworkFailure(cause)
        ? `Could not upload to Blossom server ${origin} from this browser (CORS or network blocked).`
        : diagnose(cause).message,
      {
        operation: 'upload Blossom blob',
        target: origin,
        cause,
        recovery:
          'Verify the Blossom server allows browser CORS uploads (PUT /upload) or switch to https://blossom.napplet.soy.',
      },
    );
  } finally {
    deadline.close();
    await response?.body?.cancel().catch(() => {});
  }

  // Independent read-back verification.
  const verifyDeadline = transferDeadline({
    totalMs: timeouts.verificationMs,
    idleMs: timeouts.idleMs,
    signal: input.signal,
    label: 'Blossom verification download',
  });
  let verifyResponse: Response | undefined;
  try {
    verifyResponse = await verifyDeadline.wait(
      fetcher(`${origin}/${hash}`, {
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: verifyDeadline.signal,
      }),
    );
    if (!verifyResponse.ok) {
      throw new Error(`Blossom read-back returned HTTP ${verifyResponse.status}.`);
    }
    const stored = await readBounded(verifyResponse, input.bytes.byteLength, verifyDeadline);
    if (stored.byteLength !== input.bytes.byteLength || (await sha256(stored)) !== hash) {
      throw new Error('Uploaded blob failed independent SHA-256 read-back verification.');
    }
  } catch (error) {
    const cause = verifyDeadline.signal.aborted ? verifyDeadline.signal.reason : error;
    throw new DiagnosticError('BLOSSOM_VERIFY', 'Uploaded blob could not be independently hash-verified.', {
      operation: 'verify Blossom blob',
      target: origin,
      cause,
    });
  } finally {
    verifyDeadline.close();
    await verifyResponse?.body?.cancel().catch(() => {});
  }

  return { descriptor, hash, created: response.status === 201 };
}

/**
 * Publish a compiled napplet directly from the browser:
 * 1. Upload HTML artifact to Blossom (BUD-11 + read-back hash check)
 * 2. Optionally publish Git source to a CORS-enabled GRASP host (kind 30617 + 30618 + push main)
 * 3. Sign and publish the standalone NIP-5D kind-35129 manifest to Nostr relays.
 */
export async function publishFromBrowser(input: {
  html: string;
  metadata: BrowserPublishMetadata;
  targets: BrowserPublishTargets;
  signer: BrowserSigner;
  git?: BrowserPublishGit;
  publishSource?: boolean;
  local?: boolean;
  signal?: AbortSignal;
  client?: BrowserRelayClient;
  fetcher?: typeof fetch;
  onProgress?: (stage: string, detail: string) => void;
}): Promise<BrowserPublishResult> {
  input.signal?.throwIfAborted();

  const identifier = input.metadata.identifier.trim();
  const title = input.metadata.title.trim();
  const description = input.metadata.description.trim();
  if (!IDENTIFIER_PATTERN.test(identifier)) {
    throw new DiagnosticError(
      'INVALID_IDENTIFIER',
      'Use a 1–13 character lowercase identifier (letters, digits, hyphens).',
      { operation: 'publish napplet from browser' },
    );
  }
  if (!title || title.length > 160) {
    throw new DiagnosticError('INVALID_TITLE', 'Provide a title of 1–160 characters.', {
      operation: 'publish napplet from browser',
    });
  }
  if (!description || description.length > 1000) {
    throw new DiagnosticError(
      'INVALID_DESCRIPTION',
      'Provide a plain-text description of 1–1,000 characters.',
      { operation: 'publish napplet from browser' },
    );
  }
  const requires = [...new Set(input.metadata.requires ?? [])];
  const optionalDomains = [...new Set(input.metadata.optionalDomains ?? [])];
  if (
    requires.length > 32 ||
    optionalDomains.length > 32 ||
    [...requires, ...optionalDomains].some((d) => !DOMAIN_PATTERN.test(d))
  ) {
    throw new DiagnosticError('INVALID_DOMAINS', 'Invalid required or optional NAP domain name.', {
      operation: 'publish napplet from browser',
    });
  }
  const topics = [...new Set((input.metadata.topics ?? []).map(normalizeTopic).filter(Boolean))].slice(
    0,
    32,
  );

  const htmlBytes = new TextEncoder().encode(input.html);
  if (!htmlBytes.byteLength) {
    throw new DiagnosticError('ARTIFACT_EMPTY', 'Compile the napplet before publishing.', {
      operation: 'publish napplet from browser',
    });
  }
  if (htmlBytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new DiagnosticError(
      'ARTIFACT_TOO_LARGE',
      `Compiled HTML exceeds the ${MAX_ARTIFACT_BYTES / 1024 ** 2} MiB publishing limit.`,
      { operation: 'publish napplet from browser' },
    );
  }

  const blossom = blossomOrigin(input.targets.blossom, input.local);
  const mirrors = [...new Set((input.targets.mirrors ?? []).filter((r) => r && r !== input.targets.relay))].slice(
    0,
    7,
  );
  const ownedClient = !input.client;
  const client: BrowserRelayClient =
    input.client ?? new ProtocolClient(() => [input.targets.relay, ...mirrors]);

  try {
    input.onProgress?.(
      'upload',
      `Uploading verified HTML (${Math.ceil(htmlBytes.byteLength / 1024)} KiB) to ${blossom}…`,
    );
    const uploaded = await uploadBrowserBlob({
      origin: blossom,
      bytes: htmlBytes,
      type: 'text/html',
      signer: input.signer,
      local: input.local,
      signal: input.signal,
      fetcher: input.fetcher,
    });
    const artifactHash = uploaded.hash;

    let sourceUrl: string | undefined;
    let sourceCommit: string | undefined;

    if (input.publishSource && input.targets.grasp && input.git) {
      input.signal?.throwIfAborted();
      const view = await input.git.view();
      if (view.changes.length) {
        throw new DiagnosticError(
          'DIRTY_WORKSPACE',
          'Checkpoint uncommitted browser changes before publishing Git source.',
          {
            operation: 'publish browser Git source',
            recovery: 'Create a local browser checkpoint first, or publish without Git source push.',
          },
        );
      }
      const urls = graspBrowserUrls(input.targets.grasp, input.signer.pubkey, identifier, input.local);
      const rootCommit = await input.git.rootCommit();
      const commit = gitOid(view.head);

      const graspRelayClient =
        input.client ?? new ProtocolClient(() => [urls.relay]);
      let expectedMain = ZERO_OID;
      try {
        const priorStates = await graspRelayClient
          .query(
            [{ kinds: [30618], authors: [input.signer.pubkey], '#d': [identifier], limit: 5 }],
            [urls.relay],
            input.signal,
          )
          .catch(() => [] as SignedEvent[]);
        const latestPrior = [...priorStates].sort(
          (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
        )[0];
        const priorMain = latestPrior?.tags.find((t) => t[0] === 'refs/heads/main')?.[1];
        if (priorMain && /^[a-f0-9]{40}$/.test(priorMain)) {
          expectedMain = priorMain;
        }
        const sourceNow = Math.max(
          Math.floor(Date.now() / 1000),
          (latestPrior?.created_at ?? 0) + 1,
        );

        input.onProgress?.('source', `Signing NIP-34 repository state for ${urls.origin}…`);
        const announcement = await signExactBrowserEvent(input.signer, {
          kind: 30617,
          created_at: sourceNow,
          content: '',
          tags: [
            ['d', identifier],
            ['name', title],
            ['clone', urls.clone],
            ['relays', urls.relay],
            ['r', rootCommit, 'euc'],
          ],
        });
        const stateEvent = await signExactBrowserEvent(input.signer, {
          kind: 30618,
          created_at: sourceNow,
          content: '',
          tags: [
            ['d', identifier],
            ['refs/heads/main', commit],
            ['HEAD', 'ref: refs/heads/main'],
          ],
        });
        await graspRelayClient.publish(announcement, [urls.relay], input.signal);
        await graspRelayClient.publish(stateEvent, [urls.relay], input.signal);
      } finally {
        if (!input.client) graspRelayClient.close();
      }

      input.onProgress?.('source', `Pushing Git commit ${commit.slice(0, 8)} to ${urls.origin}…`);
      try {
        await input.git.push(urls.clone, expectedMain);
      } catch (cause) {
        if (isCorsOrNetworkFailure(cause)) {
          throw new DiagnosticError(
            'GRASP_CORS_UNAVAILABLE',
            `Git host ${urls.origin} rejected or blocked browser CORS smart-HTTP push.`,
            {
              operation: 'push source to GRASP from browser',
              target: urls.clone,
              cause,
              recovery:
                'Export your browser backup and publish with soyLI locally, switch to a CORS-enabled GRASP host (e.g. https://git.napplet.soy), or uncheck Git source push to publish the HTML artifact directly.',
            },
          );
        }
        throw new DiagnosticError(
          'GRASP_PUSH_FAILED',
          'Could not push browser Git source to GRASP.',
          {
            operation: 'push source to GRASP from browser',
            target: urls.clone,
            cause,
            recovery:
              'Check GRASP branch state and CORS support, or export your browser backup and run soyLI locally.',
          },
        );
      }
      sourceUrl = urls.portable;
      sourceCommit = commit;
    }

    input.signal?.throwIfAborted();
    input.onProgress?.('sign', 'Approve the NIP-5D napplet manifest signature in your signer…');
    const now = Math.floor(Date.now() / 1000);
    const manifestTemplate: EventTemplate = {
      kind: NAPPLET_KIND,
      created_at: now,
      content: description,
      tags: [
        ['d', identifier],
        ['x', artifactHash],
        ['title', title],
        ['server', blossom],
        ...requires.map((r) => ['R', r]),
        ...optionalDomains.map((o) => ['O', o]),
        ...topics.map((t) => ['t', t]),
        ...(sourceUrl ? [['source', sourceUrl]] : []),
        ...(sourceCommit ? [['source-commit', sourceCommit]] : []),
        ...(input.metadata.remix?.revision
          ? [['remix-version', input.metadata.remix.revision]]
          : []),
      ],
    };
    const manifest = await signExactBrowserEvent(input.signer, manifestTemplate);
    await validateManifest(manifest);

    input.onProgress?.('relay', `Publishing signed manifest to ${input.targets.relay}…`);
    await client.publish(manifest, [input.targets.relay], input.signal);

    // Best-effort copies to mirror relays; failures never undo primary publication.
    const mirrorErrors: Record<string, string> = {};
    for (const mirror of mirrors) {
      if (input.signal?.aborted) break;
      try {
        const mirrorClient = input.client ?? new ProtocolClient(() => [mirror]);
        try {
          await mirrorClient.publish(manifest, [mirror], input.signal);
        } finally {
          if (!input.client) mirrorClient.close();
        }
      } catch (error) {
        mirrorErrors[mirror] = redactDiagnostic(
          error instanceof Error ? error.message : String(error),
          300,
        );
      }
    }

    const naddr = encodeAddress(
      { kind: NAPPLET_KIND, pubkey: input.signer.pubkey, identifier },
      [input.targets.relay, ...mirrors],
    );
    const site = (input.targets.site ?? 'https://napplet.soy').replace(/\/+$/, '');
    return {
      manifest,
      naddr,
      artifactHash,
      blossomUrl: `${blossom}/${artifactHash}`,
      url: `${site}/n/${naddr}`,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(sourceCommit ? { sourceCommit } : {}),
      mirrorErrors,
    };
  } finally {
    if (ownedClient) client.close();
  }
}

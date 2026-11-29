import type { EventTemplate } from 'nostr-tools';
import {
  readRepository,
  type Repository,
} from '../../../packages/collaboration/src/protocol';
import { ProtocolClient } from '../../../packages/client/src/nostr';
import { DiagnosticError, redactDiagnostic } from '../../../packages/diagnostics/src';
import { sha256, SNAPSHOT_KIND, type SignedEvent } from '../../../packages/protocol/src';
import { validateManifest } from '../../../packages/protocol/src/manifest';
import {
  gitOid,
  gitProposalRef,
  gitUrl,
  type GitProposalPushResult,
  type GitView,
} from '../browser-git-contract';
import {
  isCorsOrNetworkFailure,
  signExactBrowserEvent,
  uploadBrowserBlob,
  type BrowserRelayClient,
  type BrowserSigner,
} from './publish';

export type BrowserProposalGit = {
  view(): Promise<GitView>;
  pushProposalRef(
    url: string,
    eventId: string,
    expectedCommit?: string,
  ): Promise<GitProposalPushResult>;
};

export type BrowserProposalResult = {
  proposalId: string;
  revisionId: string;
  event: SignedEvent;
  commit: string;
  baseCommit: string;
  remoteRef: string;
  hostedCloneUrl: string;
  alreadyHosted: boolean;
  previewUrl?: string;
};

/** Select browser-eligible smart-HTTP clone URLs (HTTPS .git, or loopback HTTP .git in local mode). */
export function selectBrowserCloneUrls(clones: string[], local = false): string[] {
  const valid: string[] = [];
  for (const candidate of clones) {
    try {
      const normalized = gitUrl(candidate);
      const parsed = new URL(normalized);
      if (parsed.protocol === 'http:' && !local) continue;
      if (!valid.includes(normalized)) valid.push(normalized);
    } catch {
      // Skip non-HTTP/non-Git clone URLs such as ssh:// or git://.
    }
  }
  return valid;
}

function sanitizeBranchName(raw?: string): string {
  const cleaned = (raw ?? 'browser-proposal')
    .trim()
    .replace(/^pr\//i, '')
    .replace(/[^a-zA-Z0-9._/-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '')
    .slice(0, 80);
  return cleaned || 'browser-proposal';
}

/**
 * Submit a forkless GRASP-01 NIP-34 proposal (kind 1618 root or kind 1619 update) directly
 * from the browser:
 * 1. Optionally attach a checked Blossom playable preview (`soy-preview`).
 * 2. Sign exact kind-1618/1619 proposal event.
 * 3. Publish event FIRST to upstream repository relays (GRASP-01 purgatory requirement).
 * 4. Push commit directly to `refs/nostr/<event-id>` with old-OID safety and remote read-back.
 * 5. Confirm signed event is queryable on upstream relays.
 *
 * When third-party Git hosts lack browser CORS headers, retains per-host causes and reports
 * clear recovery steps (export browser backup & run `soyli propose`, or enable GRASP CORS).
 */
export async function proposeFromBrowser(input: {
  repository: Repository | string;
  description: string;
  baseCommit: string;
  branchName?: string;
  existingProposal?: { rootId: string; rootPubkey: string };
  git: BrowserProposalGit;
  signer: BrowserSigner;
  preview?: {
    html: string;
    blossomOrigin: string;
    title: string;
    requires?: string[];
  };
  local?: boolean;
  signal?: AbortSignal;
  client?: BrowserRelayClient;
  fetcher?: typeof fetch;
  onProgress?: (stage: string, detail: string) => void;
}): Promise<BrowserProposalResult> {
  input.signal?.throwIfAborted();
  const description = input.description.trim();
  if (!description || description.length > 8000) {
    throw new DiagnosticError(
      'INVALID_PROPOSAL_DESCRIPTION',
      'Provide a proposal description of 1–8,000 characters.',
      { operation: 'prepare browser proposal' },
    );
  }
  const baseCommit = gitOid(input.baseCommit);

  const view = await input.git.view();
  if (view.changes.length) {
    throw new DiagnosticError(
      'DIRTY_WORKSPACE',
      'Checkpoint uncommitted browser changes before proposing.',
      {
        operation: 'prepare browser proposal',
        recovery: 'Create a browser checkpoint first, then submit the proposal.',
      },
    );
  }
  const commit = gitOid(view.head);
  if (commit === baseCommit) {
    throw new DiagnosticError(
      'NO_PROPOSAL_CHANGES',
      'There are no new commits beyond the upstream base commit to propose.',
      {
        operation: 'prepare browser proposal',
        recovery: 'Make edits and create a browser checkpoint before submitting a proposal.',
      },
    );
  }

  let repository: Repository;
  if (typeof input.repository === 'string') {
    const lookupClient = input.client ?? new ProtocolClient(() => []);
    try {
      repository = await readRepository(lookupClient as ProtocolClient, input.repository);
    } finally {
      if (!input.client) lookupClient.close();
    }
  } else {
    repository = input.repository;
  }

  if (!repository.relays.length) {
    throw new DiagnosticError(
      'PROPOSAL_RELAYS_MISSING',
      'The upstream repository does not announce any relays for forkless proposals.',
      { operation: 'prepare browser proposal', target: repository.address },
    );
  }

  const clones = selectBrowserCloneUrls(repository.clones, input.local);
  if (!clones.length) {
    throw new DiagnosticError(
      'PROPOSAL_CLONES_UNSUPPORTED',
      'The upstream repository has no browser-compatible HTTPS smart-HTTP Git clone URLs.',
      {
        operation: 'prepare browser proposal',
        target: repository.address,
        recovery:
          'Export your browser backup and submit the proposal with soyLI locally, which supports native Git transports.',
      },
    );
  }

  if (input.existingProposal) {
    if (
      !/^[a-f0-9]{64}$/.test(input.existingProposal.rootId) ||
      !/^[a-f0-9]{64}$/.test(input.existingProposal.rootPubkey)
    ) {
      throw new DiagnosticError(
        'INVALID_PROPOSAL_PARENT',
        'Existing proposal rootId and rootPubkey must be 64-character lowercase hex.',
        { operation: 'prepare browser proposal' },
      );
    }
    if (input.existingProposal.rootPubkey !== input.signer.pubkey) {
      throw new DiagnosticError(
        'PROPOSAL_AUTHOR_MISMATCH',
        'Only the original proposal author can publish kind-1619 revision updates.',
        {
          operation: 'prepare browser proposal',
          recovery:
            'Switch to the original proposal author account, or submit a new root proposal (kind 1618) under your current account.',
        },
      );
    }
  }

  const ownedClient = !input.client;
  const client: BrowserRelayClient =
    input.client ?? new ProtocolClient(() => repository.relays);

  try {
    const now = Math.floor(Date.now() / 1000);
    let soyPreviewTag: string[] | undefined;
    let previewUrl: string | undefined;

    if (input.preview) {
      input.signal?.throwIfAborted();
      const htmlBytes = new TextEncoder().encode(input.preview.html);
      input.onProgress?.('upload', 'Uploading playable preview HTML to Blossom…');
      const uploadedHtml = await uploadBrowserBlob({
        origin: input.preview.blossomOrigin,
        bytes: htmlBytes,
        type: 'text/html',
        signer: input.signer,
        local: input.local,
        signal: input.signal,
        fetcher: input.fetcher,
      });
      input.onProgress?.('sign', 'Signing optional playable preview manifest…');
      const previewManifest = await signExactBrowserEvent(input.signer, {
        kind: SNAPSHOT_KIND,
        created_at: now,
        content: description.slice(0, 1000),
        tags: [
          ['title', input.preview.title.trim().slice(0, 160) || 'Proposed preview'],
          ['x', uploadedHtml.hash],
          ['server', new URL(input.preview.blossomOrigin).origin],
          ['source-commit', commit],
          ...(input.preview.requires ?? []).map((r) => ['R', r]),
        ],
      });
      await validateManifest(previewManifest);
      const descriptorBytes = new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          commit,
          manifest: previewManifest,
          check: { profile: 'browser-studio-v1', browser: 'browser-compiler' },
        }),
      );
      const uploadedDescriptor = await uploadBrowserBlob({
        origin: input.preview.blossomOrigin,
        bytes: descriptorBytes,
        type: 'application/json',
        signer: input.signer,
        local: input.local,
        signal: input.signal,
        fetcher: input.fetcher,
      });
      previewUrl = `${new URL(input.preview.blossomOrigin).origin}/${uploadedDescriptor.hash}`;
      soyPreviewTag = ['soy-preview', previewUrl, await sha256(descriptorBytes), commit];
    }

    input.signal?.throwIfAborted();
    input.onProgress?.('sign', 'Approve the NIP-34 proposal signature in your signer…');
    const isUpdate = Boolean(input.existingProposal);
    const subject = description.split('\n')[0].trim().slice(0, 160) || 'Browser Studio proposal';
    const branchName = sanitizeBranchName(input.branchName);

    const template: EventTemplate = {
      kind: isUpdate ? 1619 : 1618,
      created_at: now,
      content: description,
      tags: [
        ['a', repository.address],
        ...(repository.euc ? [['r', repository.euc]] : []),
        ...repository.maintainers.map((p) => ['p', p]),
        ...(isUpdate
          ? [
              ['E', input.existingProposal!.rootId],
              ['P', input.existingProposal!.rootPubkey],
            ]
          : [
              ['subject', subject],
              ['branch-name', branchName],
            ]),
        ['c', commit],
        ['clone', ...clones],
        ['merge-base', baseCommit],
        ...(soyPreviewTag ? [soyPreviewTag] : []),
      ],
    };

    const event = await signExactBrowserEvent(input.signer, template);
    const remoteRef = gitProposalRef(event.id);

    // GRASP-01 order: deliver the signed event to upstream relays BEFORE pushing refs/nostr/<event-id>.
    input.onProgress?.('relay', 'Publishing signed proposal event to upstream relays…');
    await client.publish(event, repository.relays, input.signal);

    let hostedCloneUrl = '';
    let alreadyHosted = false;
    const failures: Array<{ url: string; cors: boolean; cause: unknown; detail: string }> = [];

    for (const cloneUrl of clones) {
      input.signal?.throwIfAborted();
      try {
        input.onProgress?.(
          'source',
          `Pushing immutable ref ${remoteRef.slice(0, 22)}… to ${new URL(cloneUrl).host}…`,
        );
        const pushed = await input.git.pushProposalRef(cloneUrl, event.id, commit);
        hostedCloneUrl = cloneUrl;
        alreadyHosted = pushed.alreadyHosted;
        break;
      } catch (cause) {
        const cors = isCorsOrNetworkFailure(cause);
        const message = redactDiagnostic(
          cause instanceof Error ? cause.message : String(cause),
          400,
        );
        failures.push({
          url: cloneUrl,
          cors,
          cause,
          detail: `${cloneUrl}: ${cors ? 'CORS/network blocked — ' : ''}${message}`,
        });
      }
    }

    if (!hostedCloneUrl) {
      const anyCors = failures.some((f) => f.cors);
      const cause =
        failures.length === 1
          ? failures[0].cause
          : new AggregateError(
              failures.map((f) =>
                f.cause instanceof Error ? f.cause : new Error(f.detail),
              ),
              'All upstream proposal Git hosts failed.',
            );
      throw new DiagnosticError(
        anyCors ? 'PROPOSAL_GIT_CORS' : 'PROPOSAL_HOSTING',
        anyCors
          ? 'Upstream Git host blocked browser CORS push for the proposal ref.'
          : 'No upstream clone server hosted the immutable proposal ref.',
        {
          operation: 'push browser NIP-34 proposal ref',
          target: repository.address,
          detail: failures.map((f) => f.detail).join('\n'),
          cause,
          recovery: anyCors
            ? `Your proposal event was signed (${event.id.slice(0, 12)}…), but the upstream Git host does not allow browser CORS smart-HTTP pushes to ${remoteRef}. Export your browser copy and submit with soyLI locally, or enable GRASP smart-HTTP CORS headers (OPTIONS/GET/POST on *.git/info/refs and *.git/git-receive-pack) on the upstream Git host.`
            : `Check the upstream Git rejection above, then retry from commit ${commit.slice(0, 8)} or export your browser copy for soyLI. No contributor fork was created.`,
        },
      );
    }

    input.onProgress?.('verify', 'Confirming signed proposal is queryable on upstream relays…');
    const visible = await client.query([{ ids: [event.id], limit: 1 }], repository.relays, input.signal);
    if (!visible.some((e) => e.id === event.id)) {
      throw new DiagnosticError(
        'PROPOSAL_UNCONFIRMED',
        'Upstream relay accepted the proposal event but did not return it on read-back.',
        {
          operation: 'confirm browser proposal',
          target: repository.address,
          recovery:
            'Wait briefly and check the upstream proposal list; your Git ref was hosted and no duplicate event is needed.',
        },
      );
    }

    return {
      proposalId: input.existingProposal?.rootId ?? event.id,
      revisionId: event.id,
      event,
      commit,
      baseCommit,
      remoteRef,
      hostedCloneUrl,
      alreadyHosted,
      ...(previewUrl ? { previewUrl } : {}),
    };
  } finally {
    if (ownedClient) client.close();
  }
}

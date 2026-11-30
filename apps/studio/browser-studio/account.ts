import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { studioTemplate, verifyStudioSignature } from '../../../packages/identity/src/studio-channel';
import type { BrowserSigner } from './publish';

export type BrowserStudioAccount = {
  pubkey: string | null;
  currentPubkey?: () => string | null;
  connect: () => Promise<void>;
  sign: (pubkey: string, template: EventTemplate) => Promise<NostrEvent>;
};

/**
 * Resolve the shell's active Nostr account signer on demand when publishing or proposing.
 * Guest editing, compiling, and local preview never invoke this helper.
 */
export async function resolveBrowserStudioSigner(
  account?: BrowserStudioAccount,
  options: { beforeConnect?: () => void } = {},
): Promise<BrowserSigner> {
  if (!account) {
    throw new Error('Connect a Nostr account in the shell before signing.');
  }
  const readPubkey = () => (account.currentPubkey ? account.currentPubkey() : account.pubkey);
  let pubkey = readPubkey();
  if (!pubkey) {
    options.beforeConnect?.();
    await account.connect();
    pubkey = readPubkey();
  }
  if (!pubkey) {
    throw new Error(
      'Choose or connect your Nostr account in the shell menu, then reopen Publish or Propose to sign.',
    );
  }
  const pinned = pubkey;
  return {
    pubkey: pinned,
    async signEvent(input: EventTemplate) {
      if (readPubkey() !== pinned) {
        throw new Error('Your selected shell account changed. Reconnect before continuing.');
      }
      const template = studioTemplate.parse(input);
      const signed = verifyStudioSignature(pinned, template, await account.sign(pinned, template));
      if (readPubkey() !== pinned) {
        throw new Error('Your selected shell account changed during signing.');
      }
      return signed;
    },
  };
}

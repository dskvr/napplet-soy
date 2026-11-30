import { bech32 } from '@scure/base';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** Test-only signed BOLT-11 invoice. No real wallet or provider is contacted. */
export function invoice(
  msats: number,
  description: string,
  { plainDescription }: { plainDescription?: string } = {},
) {
  const encoder = new TextEncoder(),
    key = new Uint8Array(32).fill(3);
  const words = (n: number) => {
    const values: number[] = [];
    do {
      values.unshift(n % 32);
      n = Math.floor(n / 32);
    } while (n);
    return values;
  };
  const field = (tag: number, bytes: Uint8Array) => {
    const values = bech32.toWords(bytes);
    return [tag, Math.floor(values.length / 32), values.length % 32, ...values];
  };
  const timestamp = words(Math.floor(Date.now() / 1000));
  while (timestamp.length < 7) timestamp.unshift(0);
  const expiry = words(3600);
  const data = [
    ...timestamp,
    ...field(1, sha256(sha256(encoder.encode(description)))),
    ...field(16, new Uint8Array(32).fill(9)),
    ...(plainDescription === undefined
      ? field(23, sha256(encoder.encode(description)))
      : field(13, encoder.encode(plainDescription))),
    6,
    0,
    expiry.length,
    ...expiry,
  ];
  const hrp = `lnbc${msats * 10}p`;
  const payload = bech32.fromWords(data);
  const hash = sha256(new Uint8Array([...encoder.encode(hrp), ...payload]));
  const signature = secp256k1.sign(hash, key, { prehash: false, format: 'recovered' });
  const compact = new Uint8Array(65);
  compact.set(signature.slice(1), 0);
  compact[64] = signature[0];
  return bech32.encode(hrp, [...data, ...bech32.toWords(compact)], 2000);
}

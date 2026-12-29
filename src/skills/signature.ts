// the skill index decides what counts as official, so a changed copy of it has to be refused.
// the nightly build signs it and the public half of the key is pinned here.
// file format: the signature on the first line (base64), then the json exactly as it was signed.

import { createPublicKey, verify } from 'node:crypto';

/**
 * ed25519 public keys (spki, base64) the build may sign with. a list, so a new key can be
 * accepted for a release before the old one is dropped. made by scripts/new-index-key.mjs
 */
export const INDEX_KEYS: readonly string[] = ['MCowBQYDK2VwAyEA4OST2MDGKIFqZQQ43w7bAqjVzsWcuDg8MRvfd8YB8rU='];

/** the json inside a signed index. throws unless one of the keys signed exactly these bytes */
export function openSigned(file: string, keys: readonly string[] = INDEX_KEYS): string {
  const cut = file.indexOf('\n');
  const signature = Buffer.from(file.slice(0, Math.max(cut, 0)), 'base64');
  const json = file.slice(cut + 1);
  // an ed25519 signature is 64 bytes. anything else isn't worth handing to the verifier
  const good = signature.length === 64 && keys.some((key) => verify(null, Buffer.from(json), publicKey(key), signature));
  if (!good) throw new Error('the list of official skills is not signed by trueorigin');
  return json;
}

const publicKey = (spki: string) => createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });

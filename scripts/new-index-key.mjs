#!/usr/bin/env node
// makes the key pair the skill index is signed with. run once, and again only to replace the key.
// the private half goes into a file for you to paste into the repo's SKILL_INDEX_KEY secret and
// then delete. it is never printed. the public half is printed: it goes in src/skills/signature.ts.
//
//   node scripts/new-index-key.mjs [file for the private key]
//   node scripts/new-index-key.mjs --check [file]    is this the private half of a pinned key? (needs `npm run build`)

import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2).filter((a) => a !== '--check');
const file = resolve(args[0] ?? join(homedir(), 'trueorigin-index-key.txt'));
const spki = (key) => key.export({ format: 'der', type: 'spki' }).toString('base64');

if (process.argv.includes('--check')) {
  const { INDEX_KEYS } = await import('../dist/skills/signature.js');
  const mine = spki(createPublicKey(createPrivateKey({ key: Buffer.from(readFileSync(file, 'utf8').trim(), 'base64'), format: 'der', type: 'pkcs8' })));
  const pinned = INDEX_KEYS.includes(mine);
  console.log(pinned ? 'Match: this key is pinned in src/skills/signature.ts.' : `No match. The public key for this file is:\n${mine}`);
  process.exit(pinned ? 0 : 1);
}

if (existsSync(file)) {
  console.error(`${file} already exists. Delete it first, or give another file name.`);
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
// one line of base64 each: nothing to go wrong when pasting into a secret box
writeFileSync(file, privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), { mode: 0o600 });

console.log(`Private key saved to ${file}`);
console.log('  1. Paste its contents into the SKILL_INDEX_KEY secret of the skill-index environment on GitHub.');
console.log('  2. Delete the file.');
console.log('');
console.log('Public key, for INDEX_KEYS in src/skills/signature.ts:');
console.log(spki(publicKey));

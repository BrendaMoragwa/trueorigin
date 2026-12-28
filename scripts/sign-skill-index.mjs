#!/usr/bin/env node
// signs the index the build wrote. the key comes from SKILL_INDEX_KEY and is only in this step's
// environment, not the build's. needs `npm run build` first.
//
//   node scripts/sign-skill-index.mjs skills-index.json skills-index.signed

import { createPrivateKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseIndex } from '../dist/skills/official.js';
import { openSigned } from '../dist/skills/signature.js';

const [from, to] = process.argv.slice(2);
const key = process.env.SKILL_INDEX_KEY?.trim();
if (!from || !to || !key) {
  console.error('usage: SKILL_INDEX_KEY=... node scripts/sign-skill-index.mjs <index.json> <signed file>');
  process.exit(1);
}

const json = await readFile(from, 'utf8');
parseIndex(json); // never put a signature on a file the checker would refuse to read

const signature = sign(null, Buffer.from(json), createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' }));
const signed = `${signature.toString('base64')}\n${json}`;
// read it back the way a checker will. a key that doesn't match the pinned one stops here, not on every user's machine
try {
  openSigned(signed);
} catch {
  console.error('SKILL_INDEX_KEY is not the private half of a key pinned in src/skills/signature.ts. Nothing was written.');
  process.exit(1);
}
await writeFile(to, signed);
console.error(`signed -> ${to}`);

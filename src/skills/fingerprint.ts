// fingerprints for skill folders. the nightly index build and the check on a user's machine both
// use this file, so a skill fetched from GitHub and the same skill in the index always agree.

import { createHash } from 'node:crypto';

/** what git calls a file: sha1 of "blob <size>\0<bytes>". the index gets these from git without downloading files */
export function blobId(data: Uint8Array): string {
  return createHash('sha1').update(`blob ${data.byteLength}\0`).update(data).digest('hex');
}

// os litter that file managers add on copy. nothing else is skipped: an extra file is a different skill
const LITTER = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i;

/** one skill folder: path -> git blob id. symlinks count as blobs of their target, as git stores them */
export type BlobMap = ReadonlyMap<string, string>;

/** sha256 over the sorted (path, blob) list, cut to 128 bits. same files = same digest, whatever the order */
export function folderDigest(blobs: BlobMap): string {
  const h = createHash('sha256');
  for (const path of [...blobs.keys()].filter((p) => !LITTER.test(p)).sort()) h.update(`${path}\0${blobs.get(path)}\n`);
  return h.digest('hex').slice(0, 32);
}

/** digests a local copy can have: as stored, and with windows line endings undone (git autocrlf on checkout) */
export function localDigests(files: ReadonlyMap<string, Uint8Array>, links: ReadonlyMap<string, string> = new Map()): string[] {
  const raw = new Map<string, string>();
  const lf = new Map<string, string>();
  let differs = false;
  for (const [path, data] of files) {
    raw.set(path, blobId(data));
    const unix = unixText(data);
    if (unix !== data) differs = true;
    lf.set(path, unix === data ? raw.get(path)! : blobId(unix));
  }
  for (const [path, target] of links) {
    const id = blobId(Buffer.from(target));
    raw.set(path, id);
    lf.set(path, id);
  }
  return differs ? [folderDigest(raw), folderDigest(lf)] : [folderDigest(raw)];
}

/**
 * one digest for a skill folder wherever it sits. line endings are undone first, so a copy checked
 * out on windows has the digest it had in the repo it was installed from
 */
export const seal = (files: ReadonlyMap<string, Uint8Array>, links?: ReadonlyMap<string, string>): string => localDigests(files, links).at(-1)!;

/** a text file with windows line endings undone. anything else comes back as it is, the same object */
export function unixText(data: Uint8Array): Uint8Array {
  // a zero byte early on means it isn't text, and its bytes are left alone
  if (data.subarray(0, 8192).includes(0) || !data.includes(13)) return data;
  const out = Buffer.allocUnsafe(data.byteLength);
  let n = 0;
  for (let i = 0; i < data.byteLength; i++) {
    if (!(data[i] === 13 && data[i + 1] === 10)) out[n++] = data[i]!;
  }
  return out.subarray(0, n);
}

// ---- how close two SKILL.md files are, without keeping their text

// short lines (---, ##, blank) are in every skill and say nothing about copying
const MIN_LINE = 6;

/** sorted, unique 32-bit hashes of the meaningful lines. order-free on purpose: moving a section isn't a new skill */
export function lineSketch(text: string): Uint32Array {
  const set = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line.length >= MIN_LINE) set.add(fnv1a(line));
  }
  return Uint32Array.from([...set].sort((a, b) => a - b));
}

// the index keeps this many of each SKILL.md's line hashes: the smallest ones, which are a random
// sample since the hashes are. a copy scores ~0.9, an unrelated skill ~0.1, and the error at k=32 is ~0.09
export const SAMPLE_SIZE = 32;

export const sampleOf = (s: Uint32Array): Uint32Array => s.slice(0, SAMPLE_SIZE);

/** jaccard similarity of a full sketch with a sample of another of `total` lines. exact when total <= SAMPLE_SIZE */
export function sampledSimilarity(mine: Uint32Array, sample: Uint32Array, total: number): number {
  let hits = 0;
  for (const h of sample) if (has(mine, h)) hits++;
  return similarityFromHits(hits, mine.length, sample.length, total);
}

/** the same, for a caller that already knows how many of the sample's hashes are in the full sketch */
export function similarityFromHits(hits: number, mine: number, sample: number, total: number): number {
  if (!mine || !sample || !total) return 0;
  const shared = (hits / sample) * total;
  return shared / (mine + total - shared);
}

function has(sorted: Uint32Array, x: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] === x) return true;
    if (sorted[mid]! < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** jaccard similarity of two full sketches, 0..1 */
export function sketchSimilarity(a: Uint32Array, b: Uint32Array): number {
  if (!a.length || !b.length) return 0;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      shared++;
      i++;
      j++;
    } else if (a[i]! < b[j]!) i++;
    else j++;
  }
  return shared / (a.length + b.length - shared);
}

export const encodeSketch = (s: Uint32Array): string => Buffer.from(s.buffer, s.byteOffset, s.byteLength).toString('base64');

export function decodeSketch(b64: string): Uint32Array {
  const buf = Buffer.from(b64, 'base64');
  // copy into an aligned buffer: Buffer.from may hand back a slice of a shared pool
  const out = new Uint32Array(Math.floor(buf.byteLength / 4));
  new Uint8Array(out.buffer).set(buf.subarray(0, out.length * 4));
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

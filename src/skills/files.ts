// reading a skill's files from a github tarball, a folder, or an archive inside the skill.
// bytes only: nothing is written to disk, extracted or run.

import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gunzipSync, inflateRawSync } from 'node:zlib';
import { TooLargeError } from '../adapters/http.js';

export const LIMITS = {
  /** one file */
  file: 25 * 1024 * 1024,
  files: 5000,
  /** everything in one skill, archives included */
  total: 150 * 1024 * 1024,
  /** what one repo download keeps in memory */
  tarball: 200 * 1024 * 1024,
  /** what one repo download may unpack to, kept or not */
  unpacked: 4 * 1024 * 1024 * 1024,
  /** archives inside archives */
  depth: 3,
};

export interface SkillFiles {
  /** path inside the skill -> bytes. archive members are "a.zip!/inner/path" */
  files: Map<string, Buffer>;
  /** symlink path -> target */
  links: Map<string, string>;
  /** what couldn't be read, and why */
  unread: { path: string; why: string }[];
}

export const emptySkill = (): SkillFiles => ({ files: new Map(), links: new Map(), unread: [] });

// ---- tar (github tarballs, and .tar/.tgz inside skills)

export interface TarEntry {
  path: string;
  type: 'file' | 'link' | 'other';
  data: Buffer;
  linkTarget?: string;
}

export interface Tarball {
  entries: TarEntry[];
  /** git archive puts the commit in the global pax header; github tarballs keep it */
  commit?: string;
}

/** ustar with pax and gnu long names. data are views into `tar`, not copies */
export function readTar(tar: Buffer): Tarball {
  const entries: TarEntry[] = [];
  const names = new TarNames();
  let off = 0;
  for (; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) return names.done(entries);
    const { size, type } = header(h);
    const start = off + 512;
    if (start + size > tar.length) throw new Error('truncated tar');
    const data = tar.subarray(start, start + size);
    off = start + padded(size);

    if (names.meta(type, data)) continue;
    const { path, linkTarget } = names.entry(h);
    const kind = kindOf(type);
    if (kind === 'other' && type === '5') continue; // directories carry nothing
    entries.push(kind === 'link' ? { path, type: kind, data, linkTarget } : { path, type: kind, data });
  }
  // no end-of-archive block: fine at a clean boundary, but bytes left over mean it was cut off
  if (off !== tar.length) throw new Error('truncated tar');
  return names.done(entries);
}

export interface TarScan extends Tarball {
  /** files `keep` turned down: their bytes went by unread */
  skipped: string[];
  tooLarge: string[];
}

/**
 * a .tar.gz read as it downloads, so a big repo never sits in memory whole.
 * only files `keep` accepts are held; it sees them in archive order.
 */
export async function scanTarGz(gz: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, keep: (path: string, size: number) => boolean, max = LIMITS.unpacked): Promise<TarScan> {
  const entries: TarEntry[] = [];
  const skipped: string[] = [];
  const tooLarge: string[] = [];
  const names = new TarNames();
  await pipeline(Readable.from(gz), createGunzip(), async (tar: AsyncIterable<Buffer>) => {
    const r = new ByteReader(tar[Symbol.asyncIterator](), max);
    for (;;) {
      const h = await r.read(512);
      if (!h || h.every((b) => b === 0)) return r.drain();
      const { size, type } = header(h);
      if (names.isMeta(type)) {
        // pax records are a few hundred bytes. anything near this is not a real tarball
        if (size > 1024 * 1024) throw new Error('bad tar');
        names.meta(type, ((await r.read(padded(size))) ?? truncated()).subarray(0, size));
        continue;
      }
      const { path, linkTarget } = names.entry(h);
      const kind = kindOf(type);
      if (kind === 'file' && size <= LIMITS.file && keep(path, size)) {
        // a copy, so one small file doesn't pin a whole chunk of the stream
        entries.push({ path, type: kind, data: Buffer.from(((await r.read(padded(size))) ?? truncated()).subarray(0, size)) });
        continue;
      }
      await r.skip(padded(size));
      if (kind === 'link') entries.push({ path, type: kind, data: Buffer.alloc(0), linkTarget });
      else if (kind === 'file') (size > LIMITS.file ? tooLarge : skipped).push(path);
    }
  });
  return { ...names.done(entries), skipped, tooLarge };
}

/** pulls exact byte counts off a chunked stream */
class ByteReader {
  private chunks: Buffer[] = [];
  private have = 0;
  private seen = 0;

  constructor(private readonly src: AsyncIterator<Buffer>, private readonly max: number) {}

  private async more(): Promise<boolean> {
    const r = await this.src.next();
    if (r.done) return false;
    this.seen += r.value.length;
    if (this.seen > this.max) throw new TooLargeError(`unpacks to over ${Math.round(this.max / 2 ** 20)} MB`);
    this.chunks.push(r.value);
    this.have += r.value.length;
    return true;
  }

  /** n bytes, or undefined at a clean end */
  async read(n: number): Promise<Buffer | undefined> {
    while (this.have < n) if (!(await this.more())) return this.have ? truncated() : undefined;
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.have = rest.length;
    return all.subarray(0, n);
  }

  async skip(n: number): Promise<void> {
    while (this.have < n) {
      n -= this.have;
      this.chunks = [];
      this.have = 0;
      if (!(await this.more())) truncated();
    }
    await this.read(n);
  }

  /** the zero padding after the end block */
  async drain(): Promise<void> {
    this.chunks = [];
    while (await this.more()) this.chunks = [];
  }
}

const truncated = (): never => {
  throw new Error('truncated tar');
};

const padded = (size: number) => Math.ceil(size / 512) * 512;

function header(h: Buffer): { size: number; type: string } {
  const size = tarNumber(h.subarray(124, 136));
  if (size < 0) throw new Error('truncated tar');
  return { size, type: String.fromCharCode(h[156] ?? 0) };
}

const kindOf = (type: string): TarEntry['type'] => (type === '0' || type === '\0' || type === '7' ? 'file' : type === '2' ? 'link' : 'other');

/** pax records and gnu long names describe the header that follows them */
class TarNames {
  private commit?: string;
  private pax: Record<string, string> = {};
  private longName?: string;
  private longLink?: string;

  isMeta(type: string): boolean {
    return type === 'g' || type === 'x' || type === 'L' || type === 'K';
  }

  /** false if this is a real entry */
  meta(type: string, data: Buffer): boolean {
    if (type === 'g' || type === 'x') {
      const fields = paxFields(data);
      // git archive puts the commit in the global header
      if (type === 'x') this.pax = fields;
      else if (/^[0-9a-f]{40}$/.test(fields.comment ?? '')) this.commit = fields.comment;
      return true;
    }
    if (type === 'L') this.longName = str(data);
    else if (type === 'K') this.longLink = str(data);
    else return false;
    return true;
  }

  entry(h: Buffer): { path: string; linkTarget: string } {
    const prefix = str(h.subarray(345, 500));
    const path = this.pax.path ?? this.longName ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
    const linkTarget = this.pax.linkpath ?? this.longLink ?? str(h.subarray(157, 257));
    this.pax = {};
    this.longName = this.longLink = undefined;
    return { path, linkTarget };
  }

  done(entries: TarEntry[]): Tarball {
    return this.commit ? { entries, commit: this.commit } : { entries };
  }
}

const str = (b: Buffer) => b.toString('utf8').replace(/\0.*$/s, '');

function tarNumber(field: Buffer): number {
  // base-256 for sizes past 8 GiB: never valid here
  if ((field[0] ?? 0) & 0x80) return -1;
  const s = str(field).trim();
  return s ? parseInt(s, 8) : 0;
}

function paxFields(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = Number(data.subarray(i, space).toString());
    if (!Number.isInteger(len) || len <= 0) break;
    const rec = data.subarray(space + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

export function gunzip(data: Buffer, max = LIMITS.tarball): Buffer {
  return gunzipSync(data, { maxOutputLength: max });
}

// ---- zip (only to look inside, never to extract)

interface ZipMember {
  path: string;
  data?: Buffer;
  why?: string;
}

function readZip(zip: Buffer): ZipMember[] {
  // end of central directory: last 22 bytes, plus up to 64k of comment
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error('zip64');

  const out: ZipMember[] = [];
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const packed = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const skip = nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const path = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + skip;
    if (path.endsWith('/')) continue;
    if (flags & 1) {
      out.push({ path, why: 'password-protected' });
      continue;
    }
    if (size > LIMITS.file) {
      out.push({ path, why: 'too large' });
      continue;
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + packed);
    if (method === 0) out.push({ path, data: body });
    else if (method === 8) out.push({ path, data: inflateRawSync(body, { maxOutputLength: LIMITS.file }) });
    else out.push({ path, why: 'compressed in a way that can\'t be read' });
  }
  return out;
}

// ---- building a skill

const ARCHIVE = /\.(?:zip|tgz|tar\.gz|tar|skill|whl|nupkg|jar)$/i;
// office files are zips too, but they're documents: opening every .docx template would be noise
const OFFICE = /\.(?:docx|xlsx|pptx|dotx|xltx|potx|odt|ods|odp|epub)$/i;

/** adds a file, and what's inside it if it's an archive. keeps the skill within LIMITS */
export function addFile(skill: SkillFiles, path: string, data: Buffer, depth = 0, total = { bytes: 0 }): void {
  if (skill.files.size >= LIMITS.files || total.bytes + data.length > LIMITS.total) {
    skill.unread.push({ path, why: 'the skill is too large to read in full' });
    return;
  }
  skill.files.set(path, data);
  total.bytes += data.length;
  if (OFFICE.test(path) || !(ARCHIVE.test(path) || isZip(data) || isGzip(data))) return;
  if (depth >= LIMITS.depth) {
    skill.unread.push({ path, why: 'archives nested too deep' });
    return;
  }
  try {
    for (const m of openArchive(path, data)) {
      const inner = `${path}!/${m.path}`;
      if (m.data) addFile(skill, inner, m.data, depth + 1, total);
      else skill.unread.push({ path: inner, why: m.why ?? 'could not be read' });
    }
  } catch {
    skill.unread.push({ path, why: 'an archive that could not be opened' });
  }
}

const isZip = (b: Buffer) => b.length > 4 && b.readUInt32LE(0) === 0x04034b50;
const isGzip = (b: Buffer) => b[0] === 0x1f && b[1] === 0x8b;

function openArchive(path: string, data: Buffer): ZipMember[] {
  if (isZip(data)) return readZip(data);
  const raw = isGzip(data) ? gunzip(data, LIMITS.total) : data;
  // data.json.gz is one file compressed, not a tar: its only member is that file
  if (isGzip(data) && raw.subarray(257, 262).toString('latin1') !== 'ustar') return [{ path: posix.basename(path).replace(/\.gz$/i, '') || 'data', data: raw }];
  return readTar(raw).entries.flatMap((e) => (e.type === 'file' ? [{ path: e.path, data: e.data }] : []));
}

/** a skill folder on disk. never follows symlinks. `expand` = look inside archives too */
export async function readSkillDir(root: string, expand = true): Promise<SkillFiles> {
  const skill = emptySkill();
  const total = { bytes: 0 };
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const ent of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name === '.git' && !rel) continue;
      const full = join(dir, ent.name);
      const path = rel ? `${rel}/${ent.name}` : ent.name;
      const st = await lstat(full);
      if (st.isSymbolicLink()) skill.links.set(path, await readlink(full));
      else if (st.isDirectory()) await walk(full, path);
      else if (!st.isFile()) continue;
      else if (st.size > LIMITS.file) skill.unread.push({ path, why: 'too large' });
      else if (expand) addFile(skill, path, await readFile(full), 0, total);
      else if (skill.files.size >= LIMITS.files || total.bytes + st.size > LIMITS.tarball) skill.unread.push({ path, why: 'the folder is too large to read in full' });
      else {
        skill.files.set(path, await readFile(full));
        total.bytes += st.size;
      }
    }
  };
  await walk(root, '');
  return skill;
}

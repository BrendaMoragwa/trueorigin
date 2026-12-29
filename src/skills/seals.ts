// the seal on a skill: its fingerprint from the day it passed the install check. when the agent
// loads the skill later, the folder on disk is compared with it, so a skill that was changed after
// it was let in doesn't load unnoticed (docs/adr/0003: "is it still exactly what was checked?").
// only skills nobody could confirm are kept here. an official one is proven by the index every time.
//
// the file carries a mac over its contents, keyed with a random key (seals.key, readable by this
// user only where the file system can say so). the key is kept in another folder than the record:
// removing the record's folder leaves the key behind, and a key with no record means a record was
// there. a skill that edits the file to clear its own record, or to seal a changed copy of itself,
// fails the check. either way the record starts over and everything with no record is put to the
// user again. it is not a defence against code already running as the user, which can read the key
// and can remove both folders. the hook also refuses commands and edits that touch these files
// (record-guard.ts).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Kept } from './changes.js';

export interface SealedFolder {
  /** the fingerprints it had at the last load */
  digest: string;
  /** it has held a skill that passed the install check. stays true, or a changed skill would look like a new one */
  sealed: boolean;
  /** its files and what it could reach, the last time it loaded with the user's say or with nothing to ask */
  kept?: Kept;
  /** a change the user is being asked about, and what the folder becomes if they say yes */
  asked?: { digest: string; kept: Kept; typed?: true };
  /** the repo its skill was installed from, owner/repo[@ref]. a changed copy is compared with it (skill-source.ts) */
  source?: string;
  /** a publisher on the list had exactly these files in its repo when they changed: official, ahead of the nightly list */
  official?: true;
}

interface SealFile {
  /** fingerprint -> [what was checked, the day, the skill's name] */
  checked: Record<string, [from: string, on: string, name?: string]>;
  /** skill folder -> what it looked like last time */
  folders: Record<string, SealedFolder>;
  /** the day the record was last found changed by something else and started over */
  reset?: string;
}

// far more than anyone installs. the oldest go first
const MAX_ENTRIES = 5000;
const KEY_BYTES = 32;
const KEY_HEX = /^[0-9a-f]{64}$/;
// only the owner. windows ignores the mode, and the folder under %LOCALAPPDATA% is the user's own anyway
const OWNER_ONLY = 0o600;

/** kept apart from the cache, which is cleared by age: a seal has to outlive it */
export function sealFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRUEORIGIN_STATE_DIR) return join(env.TRUEORIGIN_STATE_DIR, 'seals.json');
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'trueorigin', 'seals.json');
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'trueorigin', 'seals.json');
}

/** where the key that signs the record lives: the config folder, not the state folder the record is in */
export function keyFile(env: NodeJS.ProcessEnv = process.env): string {
  // a state dir someone set by hand holds both: they chose the place
  if (env.TRUEORIGIN_STATE_DIR) return join(env.TRUEORIGIN_STATE_DIR, 'seals.key');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'trueorigin', 'seals.key');
}

/** the key for a record that was put somewhere by name sits next to it: seals.json -> seals.key */
export const keyBeside = (file: string): string => `${file.replace(/\.json$/i, '')}.key`;

/** the two files that make up the record. naming the record's file puts the key beside it */
export function recordFiles(file?: string, env: NodeJS.ProcessEnv = process.env): { file: string; key: string } {
  return file === undefined ? { file: sealFile(env), key: keyFile(env) } : { file, key: keyBeside(file) };
}

export class Seals {
  private dirty = false;

  private constructor(
    private readonly file: string,
    private readonly keyPath: string,
    private readonly data: SealFile,
    private key: Buffer | undefined,
  ) {}

  /**
   * a missing file is an empty record. a file that doesn't carry a valid mac, or a key left behind
   * without its file, means something other than trueorigin was at it: the record is dropped and
   * `reset` marks the day, so skills it may have vouched for get asked about again (skill-load.ts)
   */
  static async open(named?: string): Promise<Seals> {
    const { file, key: keyPath } = recordFiles(named);
    const [text, keyText] = await Promise.all([read(file), read(keyPath)]);
    const key = keyText && KEY_HEX.test(keyText.trim()) ? Buffer.from(keyText.trim(), 'hex') : undefined;
    if (text === undefined && !key) return new Seals(file, keyPath, { checked: {}, folders: {} }, undefined);

    const body = text !== undefined && key ? opened(text, key) : undefined;
    const parsed = body === undefined ? undefined : parse(body);
    if (!parsed) {
      const seals = new Seals(file, keyPath, { checked: {}, folders: {}, reset: today() }, key);
      seals.dirty = true; // the day it happened has to survive this run
      return seals;
    }
    return new Seals(file, keyPath, parsed, key);
  }

  /**
   * set when the record had to start over: the day it did. it stays set. what the lost record vouched
   * for can't be told from what arrived since (a folder's dates are whatever its last writer made
   * them), so from then on a skill with no record is asked about once, new or not
   */
  get reset(): string | undefined {
    return this.data.reset;
  }

  /** this fingerprint passed the install check */
  has(digest: string): boolean {
    return Object.hasOwn(this.data.checked, digest);
  }

  add(digest: string, from: string, name?: string): void {
    if (this.has(digest)) return;
    this.data.checked[digest] = [from, today(), ...(name ? [name] : [])] as SealFile['checked'][string];
    this.dirty = true;
  }

  /** what was being checked when this fingerprint passed: skill:owner/repo, or a folder */
  from(digest: string): string | undefined {
    return this.has(digest) ? text(this.data.checked[digest]![0]) : undefined;
  }

  /** the same, for the newest skill of this name */
  fromNamed(name: string): string | undefined {
    // entries keep the order they were added in
    return text(Object.values(this.data.checked).filter((c) => c[2] === name).at(-1)?.[0]);
  }

  /** a skill of this name passed the install check at some point, whatever its files were */
  named(name: string): boolean {
    return Object.values(this.data.checked).some((c) => c[2] === name);
  }

  /** the user is being asked about some folder */
  get asking(): boolean {
    return Object.values(this.data.folders).some((f) => f.asked !== undefined);
  }

  folder(path: string): SealedFolder | undefined {
    return Object.hasOwn(this.data.folders, path) ? this.data.folders[path] : undefined;
  }

  setFolder(path: string, next: SealedFolder): void {
    const was = this.folder(path);
    // the same fingerprints, with nothing pending and nothing new to keep: nothing to write
    if (was && was.digest === next.digest && was.sealed === next.sealed && !was.asked && !next.asked && was.kept === next.kept && was.source === next.source && was.official === next.official) return;
    this.data.folders[path] = next;
    this.dirty = true;
  }

  /** best effort, like the cache: a seal that can't be saved shouldn't break the check that made it */
  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      this.key ??= await this.newKey();
      const body = JSON.stringify({ checked: newest(this.data.checked), folders: newest(this.data.folders), ...(this.data.reset && { reset: this.data.reset }) } satisfies SealFile);
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, `${mac(body, this.key)}\n${body}`, { mode: OWNER_ONLY });
      await rename(tmp, this.file); // so a hook running at the same time never reads half a file
    } catch {
      // ignore
    }
  }

  // created once, never overwritten: two hooks starting together both end up with the one that landed first
  private async newKey(): Promise<Buffer> {
    const key = randomBytes(KEY_BYTES);
    try {
      await mkdir(dirname(this.keyPath), { recursive: true });
      await writeFile(this.keyPath, key.toString('hex'), { mode: OWNER_ONLY, flag: 'wx' });
      return key;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const existing = (await read(this.keyPath))?.trim();
      if (!existing || !KEY_HEX.test(existing)) throw e;
      return Buffer.from(existing, 'hex');
    }
  }
}

const today = () => new Date().toISOString().slice(0, 10);

// the mac says trueorigin wrote the record, not which version of it did
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const mac = (body: string, key: Buffer): string => createHmac('sha256', key).update(body).digest('hex');

/** the json behind a valid mac line, or undefined */
function opened(text: string, key: Buffer): string | undefined {
  const nl = text.indexOf('\n');
  if (nl < 0) return undefined;
  const given = Buffer.from(text.slice(0, nl).trim(), 'hex');
  const body = text.slice(nl + 1);
  const want = Buffer.from(mac(body, key), 'hex');
  return given.length === want.length && timingSafeEqual(given, want) ? body : undefined;
}

function parse(body: string): SealFile | undefined {
  let data: Partial<SealFile>;
  try {
    data = JSON.parse(body) as Partial<SealFile>;
  } catch {
    return undefined;
  }
  if (!data || typeof data !== 'object') return undefined;
  const section = <T>(v: unknown): Record<string, T> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {});
  return { checked: section(data.checked), folders: section(data.folders), ...(typeof data.reset === 'string' && { reset: data.reset }) };
}

async function read(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

// objects keep the order things were added in, so the last entries are the newest
const newest = <T>(all: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(all).slice(-MAX_ENTRIES));

// skills: fetch the repo (one tarball, no github api), find the skill folders, then for each one
// check what's hidden in it and compare it with the official skills.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { repoSlug, parseRepoUrl } from '../core/repo.js';
import type { HttpClient, NoList, RepoRef, SkillFacts, SkillReport, SourceAdapter, Subject } from '../core/types.js';
import { TooLargeError } from './http.js';
import { INDEX_MAX_BYTES } from '../skills/budget.js';
import { addFile, emptySkill, LIMITS, readSkillDir, scanTarGz, type SkillFiles } from '../skills/files.js';
import { seal } from '../skills/fingerprint.js';
import { frontMatter } from '../skills/frontmatter.js';
import { inspect, type Inspection } from '../skills/hidden.js';
import { KNOWN_BAD_RULE } from '../skills/known-bad.js';
import { INDEX_FILE, offBranch, OfficialSkills, parseIndex, plainName, sourceOf, type FetchedFrom } from '../skills/official.js';
import { INDEX_KEYS, openSigned } from '../skills/signature.js';

/** rebuilt every night from verified-sources.json, so a newly listed company needs no release */
export const SKILL_INDEX_URL = `https://raw.githubusercontent.com/BrendaMoragwa/trueorigin/skill-index/${INDEX_FILE}`;

// compressed. the biggest skill monorepos are a few hundred MB
const MAX_DOWNLOAD = 512 * 1024 * 1024;
const TOO_LARGE = 'the repo is too large to read in full';

// about 7 MB on the wire. long enough for a slow connection, and it leaves the hook half its time
const INDEX_TIMEOUT_MS = 25_000;

// usually left over from a test, and waiting won't fix it
const OWN_LIST: NoList = { reason: "TRUEORIGIN_SKILL_INDEX is set, and the list it points at can't be used", fix: 'Unset it to use the published list.' };
// the build no longer writes this release's format (docs/adr/0006)
const OLD_FORMAT: NoList = { reason: 'this version of trueorigin is too old for the list', fix: 'Update trueorigin.' };

/** the published list is gone from the address this release asks for */
export class ListRetired extends Error {
  override name = 'ListRetired';
  constructor() {
    super('the list of official skills is no longer published in the format this version reads');
  }
}

/**
 * loads the index once per process. the published one has to carry trueorigin's signature.
 * TRUEORIGIN_SKILL_INDEX points at an index of your own (a file or a url: offline, tests), which is taken as it is
 */
export class SkillIndex {
  private loading?: Promise<OfficialSkills>;

  constructor(
    private readonly http: HttpClient,
    private readonly location = process.env.TRUEORIGIN_SKILL_INDEX ?? SKILL_INDEX_URL,
    private readonly keys = INDEX_KEYS,
  ) {}

  /** the environment chose this list, not us */
  get fromEnv(): boolean {
    return this.location === process.env.TRUEORIGIN_SKILL_INDEX;
  }

  load(): Promise<OfficialSkills> {
    this.loading ??= this.fetch().catch((e: unknown) => {
      this.loading = undefined; // a failure shouldn't stick for the whole process
      throw e;
    });
    return this.loading;
  }

  private async fetch(): Promise<OfficialSkills> {
    const text = /^https:\/\//.test(this.location) ? await this.download() : await readFile(this.location, 'utf8');
    // plain json can only be an index someone pointed us at. anything else has to prove where it came from
    const own = this.location !== SKILL_INDEX_URL && text.startsWith('{');
    return parseIndex(own ? text : openSigned(text, this.keys));
  }

  private async download(): Promise<string> {
    // far bigger than an api answer. the build keeps it under this (skills/budget.ts)
    const r = await this.http.get(this.location, INDEX_MAX_BYTES, INDEX_TIMEOUT_MS);
    if (r.status === 404 && this.location === SKILL_INDEX_URL) throw new ListRetired();
    if (r.status !== 200) throw new Error(`the list of official skills returned ${r.status}`);
    return r.body;
  }
}

interface Tree {
  files: Map<string, Buffer>;
  links: Map<string, string>;
  unread: { path: string; why: string }[];
  commit?: string;
  /** files left out to stay within memory. a skill that needs them is downloaded again */
  skipped: string[];
}

/** one skill's share of a tree, as paths into it */
interface Part {
  files: string[];
  links: string[];
  unread: { path: string; why: string }[];
  /** some of its files were left out */
  cut: boolean;
}

export class SkillAdapter implements SourceAdapter<SkillFacts> {
  readonly ecosystem = 'skill' as const;

  /** `onDownload`: bytes so far for a repo download, then `done`. big repos take a while */
  constructor(
    private readonly http: HttpClient,
    private readonly index: SkillIndex,
    private readonly onDownload?: (repo: string, bytes: number, done: boolean) => void,
  ) {}

  async collect(s: Subject): Promise<SkillFacts> {
    // nothing to fetch: the host isn't one we read from
    if (s.elsewhere) return { kind: 'skill', exists: true, skills: [], errors: [], unreadable: { why: 'host', host: s.name } };
    const repo = s.local ? undefined : parseRepoUrl(s.name);
    const facts: SkillFacts = { kind: 'skill', exists: false, skills: [], errors: [], ...(repo && { repo }), ...(s.version && { ref: s.version }) };

    let tree: Tree | undefined;
    let folders: string[];
    let mdAt: Map<string, string>;
    try {
      tree = repo ? await this.download(repo, s.version) : await local(s.name);
      if (!tree) return facts;
      facts.exists = true;
      if (tree.commit) facts.commit = tree.commit;

      mdAt = skillFolders(tree);
      folders = selectSkills(tree, mdAt, s.skill);
      if (s.skill && !folders.length) return { ...facts, missing: s.skill };
      if (repo) tree = await this.fillIn(repo, tree, new Set(folders));
    } catch (e) {
      // too big is an answer, not a failure: the repo is there and we know nothing about it
      if (!(e instanceof TooLargeError)) throw e;
      return { ...facts, exists: true, unreadable: { why: 'size' } };
    }

    let missing: NoList = { reason: 'the list could not be loaded' };
    const official = await this.index.load().catch((e: unknown) => {
      if (this.index.fromEnv) missing = OWN_LIST;
      else if (e instanceof ListRetired) missing = OLD_FORMAT;
      else if (e instanceof Error && e.name === 'TimeoutError') missing = { reason: 'the list took too long to download' };
      facts.errors.push(`couldn't load the list of official skills: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    if (s.plugins) {
      const listed = repo && official?.sourceFor(repo);
      // the list vouches for a repo's default branch. anything else under its address may be someone else's
      facts.marketplace = !listed ? (official ? {} : { unchecked: missing }) : offBranch(s.version) ? { offBranch: sourceOf(listed) } : { source: sourceOf(listed) };
    }
    const from: FetchedFrom | undefined = repo && (s.version ? { repo, ref: s.version } : { repo });
    const parts = divide(tree, new Set(folders));
    for (const folder of folders) facts.skills.push(report(tree, folder, parts.get(folder)!, mdAt.get(folder), official ?? missing, from, facts.errors));
    return facts;
  }

  // `--skill a b c` checks one repo three times at once: share the download while it's in flight.
  // only in flight, so a long-running mcp server doesn't keep old trees in memory
  private readonly downloading = new Map<string, Promise<Tree | undefined>>();

  private download(repo: RepoRef, ref = 'HEAD'): Promise<Tree | undefined> {
    const key = `${repoSlug(repo)}@${ref}`.toLowerCase();
    let p = this.downloading.get(key);
    if (!p) {
      p = this.fetchTree(repo, ref).finally(() => this.downloading.delete(key));
      this.downloading.set(key, p);
    }
    return p;
  }

  /**
   * one pass over the tarball as it downloads. files are kept until the tree reaches
   * LIMITS.tarball, then only SKILL.md files (to find the skills) and what `want` asks for
   */
  private async fetchTree(repo: RepoRef, ref: string, want?: (path: string) => boolean): Promise<Tree | undefined> {
    if (!this.http.getStream) throw new Error('this http client cannot download skills');
    const slug = repoSlug(repo);
    const path = ref.split('/').map(encodeURIComponent).join('/');
    // github can take a while to start sending a big repo: say so before the first byte
    this.onDownload?.(slug, 0, false);
    const r = await this.http.getStream(`https://codeload.github.com/${slug}/tar.gz/${path}`, MAX_DOWNLOAD).catch((e: unknown) => {
      this.onDownload?.(slug, 0, true);
      throw e;
    });
    if (r.status !== 200) this.onDownload?.(slug, 0, true);
    // codeload answers 404 for a missing repo, branch or commit alike, and for private repos
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new Error(`github returned ${r.status} for the skill download`);

    let kept = 0;
    const tar = await scanTarGz(this.counted(slug, r.body), (raw, size) => {
      const p = inRepo(raw);
      if (!p || (want && !want(p))) return false;
      if (kept + size > LIMITS.tarball && posix.basename(p).toLowerCase() !== 'skill.md') return false;
      kept += size;
      return true;
    });

    const tree: Tree = { files: new Map(), links: new Map(), unread: [], skipped: [], ...(tar.commit && { commit: tar.commit }) };
    for (const e of tar.entries) {
      const p = inRepo(e.path);
      if (!p) continue;
      if (e.type === 'link') tree.links.set(p, e.linkTarget ?? '');
      else if (e.type === 'file') tree.files.set(p, e.data);
    }
    for (const raw of tar.tooLarge) {
      const p = inRepo(raw);
      if (p) tree.unread.push({ path: p, why: 'too large' });
    }
    for (const raw of tar.skipped) {
      const p = inRepo(raw);
      if (p && (!want || want(p))) tree.skipped.push(p);
    }
    return tree;
  }

  private counted(slug: string, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncIterable<Uint8Array> | Iterable<Uint8Array> {
    const report = this.onDownload;
    if (!report) return body;
    return (async function* () {
      let bytes = 0;
      try {
        for await (const chunk of body) {
          bytes += chunk.byteLength;
          report(slug, bytes, false);
          yield chunk;
        }
      } finally {
        report(slug, bytes, true);
      }
    })();
  }

  /**
   * skills the first pass couldn't keep whole: download again, at the same commit, keeping only
   * their files. what still doesn't fit stays in `skipped`, and those skills are reported unread
   */
  private async fillIn(repo: RepoRef, tree: Tree, folders: ReadonlySet<string>): Promise<Tree> {
    const inSkill = (p: string) => !skillsAbove(p, folders).next().done;
    // a skill at the root is the whole repo: a second pass would keep the same files
    if (folders.has('') || !tree.skipped.some(inSkill)) return tree;
    const again = await this.fetchTree(repo, tree.commit ?? 'HEAD', inSkill);
    if (!again) throw new Error(`${repoSlug(repo)} went away while it was being checked`);
    return again;
  }
}

/** the skill folders a path is in, innermost first: a skill kept inside another one belongs to both */
function* skillsAbove(path: string, folders: ReadonlySet<string>): Generator<string> {
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    const dir = path.slice(0, at);
    if (folders.has(dir)) yield dir;
  }
  if (folders.has('')) yield '';
}

/** hands every path to its skills in one pass. a repo can hold thousands, so not one scan of the tree each */
function divide(tree: Tree, folders: ReadonlySet<string>): Map<string, Part> {
  const parts = new Map<string, Part>();
  for (const f of folders) parts.set(f, { files: [], links: [], unread: [], cut: false });
  for (const p of tree.files.keys()) for (const f of skillsAbove(p, folders)) parts.get(f)!.files.push(p);
  for (const p of tree.links.keys()) for (const f of skillsAbove(p, folders)) parts.get(f)!.links.push(p);
  for (const u of tree.unread) for (const f of skillsAbove(u.path, folders)) parts.get(f)!.unread.push(u);
  for (const p of tree.skipped) for (const f of skillsAbove(p, folders)) parts.get(f)!.cut = true;
  return parts;
}

// github puts everything under one "owner-repo-sha/" folder
function inRepo(raw: string): string | undefined {
  const p = raw.split('/').slice(1).join('/');
  return p && !p.split('/').includes('..') ? p : undefined;
}

async function local(dir: string): Promise<Tree | undefined> {
  try {
    // archives are opened per skill in report(), once
    // ~ is the shell's, so a path typed in quotes or passed by a tool still has it
    return { ...(await readSkillDir(dir.replace(/^~(?=[\\/])/, homedir()), false)), skipped: [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw e;
  }
}

const NOT_OURS = /(?:^|\/)(?:node_modules|\.git)\//;

/** every folder with a SKILL.md, and where that file is */
function skillFolders(tree: Tree): Map<string, string> {
  const mdAt = new Map<string, string>();
  for (const p of tree.files.keys()) {
    if (posix.basename(p).toLowerCase() !== 'skill.md' || NOT_OURS.test(p)) continue;
    const dir = posix.dirname(p);
    const folder = dir === '.' ? '' : dir;
    if (!mdAt.has(folder)) mdAt.set(folder, p);
  }
  return mdAt;
}

/** the skill folders, sorted, narrowed to the one asked for (a name, or a path in the repo) */
function selectSkills(tree: Tree, mdAt: ReadonlyMap<string, string>, wanted?: string): string[] {
  const folders = [...mdAt.keys()].sort();
  if (!wanted) return folders;
  const want = wanted.replace(/\/?SKILL\.md$/i, '').replace(/^\/+|\/+$/g, '');
  if (want.includes('/')) {
    const exact = folders.filter((f) => f === want || f.endsWith(`/${want}`));
    return exact.length ? exact : folders.filter((f) => f.startsWith(`${want}/`));
  }
  const plain = plainName(want);
  const named = (f: string) => frontMatter(tree.files.get(mdAt.get(f)!)!.toString('utf8')).fields.get('name') ?? '';
  return folders.filter((f) => plainName(posix.basename(f)) === plain || plainName(named(f)) === plain);
}

/** `official` is the list, or why there isn't one */
function report(tree: Tree, folder: string, part: Part, mdAt: string | undefined, official: OfficialSkills | NoList, from: FetchedFrom | undefined, errors: string[]): SkillReport {
  const cut = folder ? folder.length + 1 : 0;
  const skill: SkillFiles = emptySkill();
  const total = { bytes: 0 };
  for (const p of part.files) addFile(skill, p.slice(cut), tree.files.get(p)!, 0, total);
  for (const p of part.links) skill.links.set(p.slice(cut), tree.links.get(p)!);
  for (const u of part.unread) skill.unread.push({ ...u, path: u.path.slice(cut) });

  const skillMd = mdAt === undefined ? undefined : tree.files.get(mdAt)!.toString('utf8');
  const fm = frontMatter(skillMd ?? '');
  // the spec limits names to lowercase letters, digits and dashes: anything else could carry instructions
  const name = plainName(fm.fields.get('name') ?? '').slice(0, 64) || plainName(posix.basename(folder)).slice(0, 64) || 'skill';
  // half a skill proves nothing either way, so nothing is looked for in one
  const found: Inspection = part.cut ? { files: skill.files.size, scripts: 0, findings: [], bundled: [] } : inspect(skill, folder ? posix.basename(folder) : undefined);
  // the skill's own files: what's inside an archive is already part of the archive's bytes
  const own = new Map([...skill.files].filter(([p]) => !p.includes('!/')));
  // a sample from a list of reported skills. one matching file is enough, so even half a skill can match
  const bad = official instanceof OfficialSkills ? official.knownBad(own, skill.links) : undefined;
  if (bad) found.findings.unshift({ rule: KNOWN_BAD_RULE, kind: 'harmful', what: `Matches a skill reported as malicious: ${bad.name} (${bad.source})`, file: bad.file ?? 'SKILL.md', more: 0 });
  let origin: SkillReport['origin'];
  try {
    origin = official instanceof OfficialSkills ? official.match({ skill, fm, name, ...(skillMd !== undefined && { skillMd }) }, from && { ...from, path: folder }) : { match: 'unchecked', ...official };
  } catch (e) {
    errors.push(`comparing ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    origin = { match: 'unchecked', reason: 'the comparison failed' };
  }
  return { path: folder, name, files: found.files, scripts: found.scripts, findings: found.findings, bundled: found.bundled, origin, ...(part.cut ? { unread: TOO_LARGE } : { digest: seal(own, skill.links) }) };
}

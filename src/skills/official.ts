// the skills we know, and what a skill is compared to. three kinds of source (docs/adr/0005): the
// companies on verified-sources.json, checked two ways; the repos a public plugin directory points
// at; and the skill repos GitHub topics turn up, which nobody vouches for. for each, the fingerprint
// of every version it published, built nightly. plus the fingerprints of skills reported as malicious.

import { createHash } from 'node:crypto';
import type { Community, IndexedSource, RepoRef, SkillOrigin, SkillVersionState, SourceKind, SourceProof } from '../core/types.js';
import { blobId, decodeSketch, lineSketch, localDigests, similarityFromHits, unixText } from './fingerprint.js';
import type { SkillFiles } from './files.js';
import { claimedAuthor, type FrontMatter } from './frontmatter.js';
import { safePath } from './hidden.js';
import { goodBad, type BadMatch, type IndexBad } from './known-bad.js';
import { plainName } from './names.js';

export { plainName };

// 3: sources carry a kind (company, directory, community), and the index carries the known-bad fingerprints
export const INDEX_SCHEMA = 3;
/** named after the format, so a release never downloads a list it can't read (docs/adr/0006) */
export const INDEX_FILE = `skills-index.v${INDEX_SCHEMA}.signed`;

export interface IndexSource {
  kind: SourceKind;
  /** the company; for a directory or community repo, the publisher's name as shown */
  company: string;
  /** owner/repo, lowercased */
  repo: string;
  state: 'current' | 'retired';
  /** checked by the build that wrote the index, not copied from the list */
  proof: SourceProof;
  /** plugin folders whose manifest names another author: [folder, author]. a marketplace repo ships other people's skills */
  others?: [string, string][];
  /** community repos only */
  community?: Community;
}

/** [folder digest, yyyy-mm-dd], newest first */
export type IndexVersion = [string, string];

export interface IndexSkill {
  /** position in `sources` */
  source: number;
  path: string;
  name: string;
  /** still in the repo's default branch */
  live: boolean;
  versions: IndexVersion[];
  /** latest version: path -> first 16 hex of the blob id */
  files: Record<string, string>;
  /** latest SKILL.md: a sample of its line hashes (see SAMPLE_SIZE), and how many lines it has */
  lines: string;
  count: number;
}

export interface IndexSite {
  company: string;
  url: string;
  /** sha256 hex -> skill name, as the company's own site publishes them */
  digests: Record<string, string>;
}

export interface SkillIndexFile {
  schema: typeof INDEX_SCHEMA;
  built: string;
  sources: IndexSource[];
  skills: IndexSkill[];
  sites: IndexSite[];
  /** fingerprints of skills reported as malicious (skills/known-bad.ts) */
  bad: IndexBad[];
}

export interface Candidate {
  /** files inside the skill folder */
  skill: SkillFiles;
  fm: FrontMatter;
  skillMd?: string;
  name: string;
}

export interface FetchedFrom {
  repo: RepoRef;
  /** as asked: a branch, tag or commit */
  ref?: string;
  /** the skill's folder in the repo */
  path?: string;
}

// below this, a shared name or a few shared lines is a coincidence, not a copy
const COPY_THRESHOLD = 0.5;
// a file in more official skills than this is boilerplate (LICENSE.txt), not evidence of copying
const COMMON_FILE = 2;
// how much closer an old copy has to be before it wins over the live skill
const LIVE_NUDGE = 0.02;
// one skill is quicker to compare with every known skill in turn than to index them all first, and
// opening the index is most of what a check costs. a repo of thousands is the other way round, so the
// lookups are built once this many skills have been compared
const LOOKUPS_AFTER = 8;
// between sources that published the same files, the better-backed one is the home of the skill
const KIND_RANK: Record<SourceKind, number> = { company: 2, directory: 1, community: 0 };

// what github's download address takes for "the default branch"
const DEFAULT_REF = 'HEAD';
const REPO = /^[a-z0-9-]+\/[a-z0-9._-]+$/;

/**
 * asked for by ref. only the default branch of a repo is its owner's for certain: under the same
 * address github also serves pull requests (refs/pull/7/head) and the commits of forks, by an id of
 * any length, and nothing about a ref says which of those it is
 */
export const offBranch = (ref: string | undefined): boolean => ref !== undefined && ref !== DEFAULT_REF;

/** a plugin author's name as the index keeps it */
export const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9 .,&'()-]{0,59}$/;

/** a version of a known skill: the skill, and the version's position in its list */
type Hit = [IndexSkill, number];

/** what a known skill (a position in data.skills) has in common with the one being checked */
interface Shared {
  i: number;
  /** its files that the checked skill has too, and its lines in the sample that it has too */
  files: number;
  lines: number;
  /** its files that aren't boilerplate, and the lines in its sample */
  own: number;
  sample: number;
}

/**
 * for closest(): which skills (positions in data.skills) have a file, or a sampled line. comparing a
 * candidate with every known skill in turn took minutes on a repo of thousands
 */
interface Lookup {
  withFile: Map<string, number[]>;
  withLine: Map<number, number[]>;
  /** per skill: files that aren't boilerplate, and lines in its sample */
  sizes: { files: number; sample: number }[];
  /** files in so many skills that sharing one says nothing (COMMON_FILE) */
  common: Set<string>;
}

export class OfficialSkills {
  private byDigest?: Map<string, Hit[]>;
  private readonly byRepo = new Map<string, IndexSource>();
  private readonly byName = new Map<string, IndexSkill>();
  private readonly badDigests = new Map<string, BadMatch>();
  private readonly badFiles = new Map<string, BadMatch>();
  private lookup?: Lookup;
  private compared = 0;
  private readonly claims: [RegExp, IndexSource][];

  constructor(readonly data: SkillIndexFile) {
    for (const s of data.sources) this.byRepo.set(s.repo, s);
    for (const skill of data.skills) {
      // the first live company skill of a name, as a search down the list would find. community
      // repos are full of skills called commit or pdf, and a shared name there says nothing
      if (!skill.live || data.sources[skill.source]!.kind !== 'company') continue;
      const name = plainName(skill.name);
      if (!this.byName.has(name)) this.byName.set(name, skill);
    }
    // a login isn't a brand, so only a company's name counts as a claim
    this.claims = data.sources.filter((s) => s.kind === 'company').map((s) => [new RegExp(`(?:^|-)${plainName(s.company)}(?:-|$)`), s]);
    for (const set of data.bad) {
      for (const [digest, name] of Object.entries(set.digests)) this.badDigests.set(digest, { source: set.source, name });
      for (const [hash, name] of Object.entries(set.files)) this.badFiles.set(hash, { source: set.source, name });
    }
  }

  get built(): string {
    return this.data.built;
  }

  private get indexed(): boolean {
    return this.compared > LOOKUPS_AFTER;
  }

  // built when closest() first needs it, not up front: a skill that matches a fingerprint never gets
  // there, and counting every file and decoding every sample takes longer than reading the index did
  private get near(): Lookup {
    if (this.lookup) return this.lookup;
    const seen = new Map<string, number>();
    for (const skill of this.data.skills) for (const blob of new Set(Object.values(skill.files))) seen.set(blob, (seen.get(blob) ?? 0) + 1);
    const common = new Set<string>();
    for (const [blob, n] of seen) if (n > COMMON_FILE) common.add(blob);

    const near: Lookup = { withFile: new Map(), withLine: new Map(), sizes: [], common };
    this.data.skills.forEach((skill, i) => {
      // once per file, not per blob: two files with the same contents count twice, on both sides
      const own = Object.values(skill.files).filter((b) => !common.has(b));
      for (const blob of own) push(near.withFile, blob, i);
      const sample = decodeSketch(skill.lines);
      for (const line of sample) push(near.withLine, line, i);
      near.sizes.push({ files: own.length, sample: sample.length });
    });
    return (this.lookup = near);
  }

  sourceFor(repo: RepoRef): IndexSource | undefined {
    return this.byRepo.get(`${repo.owner}/${repo.repo}`.toLowerCase());
  }

  /** where the company moved to, when this repo is retired */
  newer(src: IndexSource): string[] {
    return src.state === 'retired' ? this.data.sources.filter((s) => s.company === src.company && s.kind === src.kind && s.state === 'current').map((s) => s.repo) : [];
  }

  /**
   * a skill reported as malicious: the whole folder, or one of its files (the sample's own files,
   * not the ones it shares with the skill it was built from). `top` is the folder's own files
   */
  knownBad(top: ReadonlyMap<string, Uint8Array>, links: ReadonlyMap<string, string>): BadMatch | undefined {
    if (!this.badDigests.size && !this.badFiles.size) return undefined;
    for (const d of localDigests(top, links)) {
      const hit = this.badDigests.get(d);
      if (hit) return hit;
    }
    for (const [path, data] of top) {
      const hit = this.badFiles.get(blobId(unixText(data)).slice(0, 16));
      if (hit) return { ...hit, file: safePath(path) };
    }
    return undefined;
  }

  match(c: Candidate, from?: FetchedFrom): SkillOrigin {
    this.compared++;
    // the folder digest covers the skill's own files; archive members are inside one of them already
    const top = new Map([...c.skill.files].filter(([p]) => !p.includes('!/')));
    const exact = this.exact(localDigests(top, c.skill.links));
    const src = from && this.sourceFor(from.repo);

    if (src) {
      const by = from.path === undefined ? undefined : src.others?.find(([dir]) => from.path === dir || from.path!.startsWith(`${dir}/`))?.[1];
      if (by) return { match: 'vendored', company: src.company, repo: src.repo, by };
      const own = exact && this.data.sources[exact.skill.source] === src ? exact : undefined;
      // asked for by ref, it only counts when its files are a version we know (see offBranch)
      if (offBranch(from.ref) && !own) return { match: 'unlisted-ref', company: src.company, repo: src.repo };
      const base = { match: 'source', ...sourceOf(src), retired: src.state === 'retired', newer: this.newer(src) } as const;
      return own ? { ...base, version: own.state, date: own.date } : { ...base, version: 'unindexed' };
    }

    if (exact) {
      const s = this.data.sources[exact.skill.source]!;
      return { match: 'exact', ...sourceOf(s), path: exact.skill.path, version: exact.state, date: exact.date, newer: this.newer(s) };
    }

    const site = this.site(top, c.skillMd);
    if (site) return site;

    const copy = this.closest(top, c.skillMd);
    if (copy && copy.score >= COPY_THRESHOLD) {
      const s = this.data.sources[copy.skill.source]!;
      const { proof: _, ...rest } = sourceOf(s);
      return { match: 'changed', ...rest, path: copy.skill.path, date: copy.skill.versions[0]?.[1] ?? '', ...this.diff(top, copy.skill) };
    }

    const claim = this.claimed(c.fm);
    if (claim) return claim;

    const same = this.byName.get(plainName(c.name));
    if (!same) return { match: 'none' };
    const s = this.data.sources[same.source]!;
    return { match: 'none', sameNameAs: { company: s.company, repo: s.repo, path: same.path } };
  }

  private exact(digests: string[]): { skill: IndexSkill; state: SkillVersionState; date: string } | undefined {
    let best: { skill: IndexSkill; state: SkillVersionState; date: string; rank: number; first: string } | undefined;
    const known = this.indexed ? (this.byDigest ??= versionsBy(this.data.skills)) : versionsBy(this.data.skills, new Set(digests));
    for (const d of digests) {
      for (const [skill, i] of known.get(d) ?? []) {
        const src = this.data.sources[skill.source]!;
        const state: SkillVersionState = src.state === 'retired' ? 'retired' : !skill.live ? 'removed' : i === 0 ? 'current' : 'older';
        // the best match is a live skill, latest version, in a current repo of the best-backed kind.
        // between community repos with the same files, the one that had them first is the home
        const rank = KIND_RANK[src.kind] * 8 + (src.state === 'current' ? 4 : 0) + (skill.live ? 2 : 0) + (i === 0 ? 1 : 0);
        const first = skill.versions.at(-1)![1];
        if (!best || rank > best.rank || (rank === best.rank && first < best.first)) best = { skill, state, date: skill.versions[i]![1], rank, first };
      }
    }
    return best && { skill: best.skill, state: best.state, date: best.date };
  }

  private site(top: Map<string, Buffer>, skillMd: string | undefined): SkillOrigin | undefined {
    // sites publish a digest per skill file, so only a skill that is just its SKILL.md can match one
    if (top.size !== 1 || skillMd === undefined) return undefined;
    const sha = sha256([...top.values()][0]!);
    for (const s of this.data.sites) {
      if (s.digests[sha] !== undefined) return { match: 'site', company: s.company, host: new URL(s.url).hostname };
    }
    return undefined;
  }

  private closest(top: Map<string, Buffer>, skillMd: string | undefined): { skill: IndexSkill; score: number } | undefined {
    const sketch = skillMd === undefined ? undefined : lineSketch(skillMd);
    const blobs = new Set([...top.values()].map((d) => blobId(d).slice(0, 16)));
    // a skill sharing no file and no sampled line scores zero, so only the ones that share something are scored
    const { mine, shared } = this.indexed ? this.sharedByLookup(blobs, sketch) : this.sharedByScan(blobs, sketch);

    let best: { skill: IndexSkill; score: number; rank: number } | undefined;
    // in list order: between equals the earlier skill wins
    for (const s of shared) {
      const skill = this.data.skills[s.i]!;
      const fileShare = s.own ? s.files / Math.max(s.own, mine) : 0;
      const score = Math.max(fileShare, sketch ? similarityFromHits(s.lines, sketch.length, s.sample, skill.count) : 0);
      // a skill moved in its repo leaves old folders that score the same: point at the live one
      const rank = score + (skill.live ? LIVE_NUDGE : 0);
      if (score > 0 && (!best || rank > best.rank)) best = { skill, score, rank };
    }
    return best && { skill: best.skill, score: best.score };
  }

  /** `mine`: how many of the checked skill's files aren't boilerplate. `shared` is in list order */
  private sharedByLookup(blobs: ReadonlySet<string>, sketch: Uint32Array | undefined): { mine: number; shared: Shared[] } {
    const { withFile, withLine, sizes, common } = this.near;
    const mine = [...blobs].filter((b) => !common.has(b));
    const files = new Map<number, number>();
    const lines = new Map<number, number>();
    for (const blob of mine) for (const i of withFile.get(blob) ?? []) files.set(i, (files.get(i) ?? 0) + 1);
    for (const line of sketch ?? []) for (const i of withLine.get(line) ?? []) lines.set(i, (lines.get(i) ?? 0) + 1);
    const shared = [...new Set([...files.keys(), ...lines.keys()])]
      .sort((a, b) => a - b)
      .map((i) => ({ i, files: files.get(i) ?? 0, lines: lines.get(i) ?? 0, own: sizes[i]!.files, sample: sizes[i]!.sample }));
    return { mine: mine.length, shared };
  }

  /** the same answer as sharedByLookup, read straight off the list */
  private sharedByScan(blobs: ReadonlySet<string>, sketch: Uint32Array | undefined): { mine: number; shared: Shared[] } {
    const skills = this.data.skills;
    const wanted = new Set(sketch);

    // who shares anything at all, boilerplate included
    const near: { i: number; lines: number; sample: number }[] = [];
    skills.forEach((skill, i) => {
      const sample = decodeSketch(skill.lines);
      let lines = 0;
      if (wanted.size) for (const line of sample) if (wanted.has(line)) lines++;
      if (lines || hasAny(skill.files, blobs)) near.push({ i, lines, sample: sample.length });
    });

    // boilerplate is a file in more than COMMON_FILE skills. only the files in play need counting
    const inPlay = new Set(blobs);
    for (const { i } of near) for (const path in skills[i]!.files) inPlay.add(skills[i]!.files[path]!);
    const holders = new Map<string, number>();
    const last = new Map<string, number>();
    skills.forEach((skill, i) => {
      for (const path in skill.files) {
        const blob = skill.files[path]!;
        // once per skill, however many of its files have these contents
        if (!inPlay.has(blob) || last.get(blob) === i) continue;
        last.set(blob, i);
        holders.set(blob, (holders.get(blob) ?? 0) + 1);
      }
    });
    const common = (blob: string) => (holders.get(blob) ?? 0) > COMMON_FILE;

    const mine = new Set([...blobs].filter((b) => !common(b)));
    const shared: Shared[] = [];
    for (const { i, lines, sample } of near) {
      let files = 0;
      let own = 0;
      // per file, as the lookup counts them
      for (const path in skills[i]!.files) {
        const blob = skills[i]!.files[path]!;
        if (common(blob)) continue;
        own++;
        if (mine.has(blob)) files++;
      }
      if (files || lines) shared.push({ i, files, lines, own, sample });
    }
    return { mine: mine.size, shared };
  }

  private diff(top: Map<string, Buffer>, official: IndexSkill): { changed: string[]; added: string[]; missing: string[] } {
    const changed: string[] = [];
    const added: string[] = [];
    for (const [path, data] of top) {
      const want = official.files[path];
      if (want === undefined) added.push(safePath(path));
      else if (blobId(data).slice(0, 16) !== want && blobId(unixText(data)).slice(0, 16) !== want) changed.push(safePath(path));
    }
    const missing = Object.keys(official.files).filter((p) => !top.has(p)).map(safePath);
    return { changed: changed.sort(), added: added.sort(), missing: missing.sort() };
  }

  private claimed(fm: FrontMatter): SkillOrigin | undefined {
    const author = plainName(claimedAuthor(fm));
    if (!author) return undefined;
    const claim = this.claims.find(([company]) => company.test(author));
    return claim && { match: 'claims', company: claim[1].company, repo: claim[1].repo };
  }
}

/** the fields a result carries about its source */
export function sourceOf(s: IndexSource): IndexedSource {
  return { kind: s.kind, company: s.company, repo: s.repo, proof: s.proof, ...(s.community && { community: s.community }) };
}

function push<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

/** fingerprint -> the versions that have it, in list order. `only`: just these fingerprints */
function versionsBy(skills: readonly IndexSkill[], only?: ReadonlySet<string>): Map<string, Hit[]> {
  const out = new Map<string, Hit[]>();
  for (const skill of skills) {
    skill.versions.forEach(([digest], i) => {
      if (!only || only.has(digest)) push(out, digest, [skill, i]);
    });
  }
  return out;
}

function hasAny(files: Record<string, string>, blobs: ReadonlySet<string>): boolean {
  for (const path in files) if (blobs.has(files[path]!)) return true;
  return false;
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KINDS: ReadonlySet<string> = new Set<SourceKind>(['company', 'directory', 'community']);

// the hosts and the directory are printed in results, so they have to be names and nothing else
function goodProof(p: SourceProof | undefined): boolean {
  if (typeof p !== 'object' || p === null) return false;
  const host = (h: unknown) => h === undefined || (typeof h === 'string' && HOST.test(h));
  return host(p.site) && host(p.org) && (p.unread === undefined || DAY.test(String(p.unread))) && (p.approved === undefined || p.approved === true) && (p.directory === undefined || REPO.test(String(p.directory)));
}

function goodCommunity(c: unknown): c is Community {
  const x = c as Partial<Community>;
  return !!x && typeof x === 'object' && Number.isInteger(x.stars) && x.stars! >= 0 && DAY.test(String(x.since));
}

/** the index file, checked before it's trusted with anything */
export function parseIndex(json: string): OfficialSkills {
  const d = JSON.parse(json) as Partial<SkillIndexFile>;
  const fail = (why: string): never => {
    throw new Error(`skill index: ${why}`);
  };
  if (d.schema !== INDEX_SCHEMA) fail(`schema ${String(d.schema)}, expected ${INDEX_SCHEMA}`);
  if (!Array.isArray(d.sources) || !Array.isArray(d.skills) || !Array.isArray(d.sites) || !Array.isArray(d.bad) || typeof d.built !== 'string') fail('missing sections');
  for (const s of d.sources!) {
    if (typeof s.company !== 'string' || !REPO.test(s.repo) || (s.state !== 'current' && s.state !== 'retired') || !KINDS.has(s.kind)) fail('bad source');
    if (!goodProof(s.proof) || (s.kind === 'directory') !== (s.proof.directory !== undefined)) fail('bad proof');
    // a community repo has its numbers and nothing else does
    if ((s.kind === 'community') !== (s.community !== undefined) || (s.community !== undefined && !goodCommunity(s.community))) fail('bad source');
    // author names are shown to the AI, so they get the same plain-characters rule as file names
    if (s.others !== undefined && !(Array.isArray(s.others) && s.others.every((o) => Array.isArray(o) && typeof o[0] === 'string' && typeof o[1] === 'string' && AUTHOR.test(o[1])))) fail('bad source');
  }
  for (const s of d.skills!) {
    if (!d.sources![s.source] || !Array.isArray(s.versions) || !s.versions.length || typeof s.files !== 'object' || typeof s.lines !== 'string' || typeof s.count !== 'number') fail('bad skill');
  }
  if (!d.bad!.every(goodBad)) fail('bad known-bad section');
  return new OfficialSkills(d as SkillIndexFile);
}

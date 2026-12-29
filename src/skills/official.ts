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
// between sources that published the same files, the better-backed one is the home of the skill
const KIND_RANK: Record<SourceKind, number> = { company: 2, directory: 1, community: 0 };

const FULL_SHA = /^[0-9a-f]{40}$/i;
const REPO = /^[a-z0-9-]+\/[a-z0-9._-]+$/;

/** a plugin author's name as the index keeps it */
export const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9 .,&'()-]{0,59}$/;

/**
 * for closest(): which skills (positions in data.skills) have a file, or a sampled line. comparing a
 * candidate with every known skill in turn took minutes on a repo of thousands
 */
interface Lookup {
  withFile: Map<string, number[]>;
  withLine: Map<number, number[]>;
  /** per skill: files that aren't boilerplate, and lines in its sample */
  sizes: { files: number; sample: number }[];
}

export class OfficialSkills {
  private readonly byDigest = new Map<string, [IndexSkill, number][]>();
  private readonly byRepo = new Map<string, IndexSource>();
  private readonly byName = new Map<string, IndexSkill>();
  private readonly common = new Set<string>();
  private readonly badDigests = new Map<string, BadMatch>();
  private readonly badFiles = new Map<string, BadMatch>();
  private lookup?: Lookup;
  private readonly claims: [RegExp, IndexSource][];

  constructor(readonly data: SkillIndexFile) {
    for (const s of data.sources) this.byRepo.set(s.repo, s);
    const seen = new Map<string, number>();
    for (const skill of data.skills) {
      skill.versions.forEach(([digest], i) => {
        const list = this.byDigest.get(digest) ?? [];
        list.push([skill, i]);
        this.byDigest.set(digest, list);
      });
      for (const blob of new Set(Object.values(skill.files))) seen.set(blob, (seen.get(blob) ?? 0) + 1);
      // the first live company skill of a name, as a search down the list would find. community
      // repos are full of skills called commit or pdf, and a shared name there says nothing
      const name = plainName(skill.name);
      if (skill.live && data.sources[skill.source]!.kind === 'company' && !this.byName.has(name)) this.byName.set(name, skill);
    }
    for (const [blob, n] of seen) if (n > COMMON_FILE) this.common.add(blob);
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

  // built on the first closest(), not up front: a skill that matches a fingerprint never gets there,
  // and decoding every sample is most of the time it takes to open the index
  private get near(): Lookup {
    if (this.lookup) return this.lookup;
    const near: Lookup = { withFile: new Map(), withLine: new Map(), sizes: [] };
    this.data.skills.forEach((skill, i) => {
      // once per file, not per blob: two files with the same contents count twice, on both sides
      const own = Object.values(skill.files).filter((b) => !this.common.has(b));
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
    // the folder digest covers the skill's own files; archive members are inside one of them already
    const top = new Map([...c.skill.files].filter(([p]) => !p.includes('!/')));
    const exact = this.exact(localDigests(top, c.skill.links));
    const src = from && this.sourceFor(from.repo);

    if (src) {
      const by = from.path === undefined ? undefined : src.others?.find(([dir]) => from.path === dir || from.path!.startsWith(`${dir}/`))?.[1];
      if (by) return { match: 'vendored', company: src.company, repo: src.repo, by };
      const own = exact && this.data.sources[exact.skill.source] === src ? exact : undefined;
      // github serves a fork's commits under the parent repo's address, so a pinned commit only counts if we know it
      if (from.ref && FULL_SHA.test(from.ref) && !own) return { match: 'unlisted-commit', company: src.company, repo: src.repo };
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
    for (const d of digests) {
      for (const [skill, i] of this.byDigest.get(d) ?? []) {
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
    const mine = new Set([...top.values()].map((d) => blobId(d).slice(0, 16)).filter((b) => !this.common.has(b)));
    // a skill sharing no file and no sampled line scores zero, so only the ones that share something are scored
    const { withFile, withLine, sizes } = this.near;
    const files = new Map<number, number>();
    const lines = new Map<number, number>();
    for (const blob of mine) for (const i of withFile.get(blob) ?? []) files.set(i, (files.get(i) ?? 0) + 1);
    for (const line of sketch ?? []) for (const i of withLine.get(line) ?? []) lines.set(i, (lines.get(i) ?? 0) + 1);

    let best: { skill: IndexSkill; score: number; rank: number } | undefined;
    // in list order: between equals the earlier skill wins
    for (const i of [...new Set([...files.keys(), ...lines.keys()])].sort((a, b) => a - b)) {
      const skill = this.data.skills[i]!;
      const size = sizes[i]!;
      const fileShare = size.files ? (files.get(i) ?? 0) / Math.max(size.files, mine.size) : 0;
      const score = Math.max(fileShare, sketch ? similarityFromHits(lines.get(i) ?? 0, sketch.length, size.sample, skill.count) : 0);
      // a skill moved in its repo leaves old folders that score the same: point at the live one
      const rank = score + (skill.live ? LIVE_NUDGE : 0);
      if (score > 0 && (!best || rank > best.rank)) best = { skill, score, rank };
    }
    return best && { skill: best.skill, score: best.score };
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

function push<K>(lists: Map<K, number[]>, key: K, i: number): void {
  const list = lists.get(key);
  if (list) list.push(i);
  else lists.set(key, [i]);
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

// reads one repo for the skill index: every skill folder it ever had, with the fingerprint of each
// version, from a clone without file contents (blob:none). git is started a handful of times per
// repo, however many skills it has: one walk of the history, one question about every folder at
// every commit that changed it, and the folders' trees read in bulk (dist/skills/history.js).

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { encodeSketch, folderDigest, lineSketch, sampleOf } from '../../dist/skills/fingerprint.js';
import { frontMatter } from '../../dist/skills/frontmatter.js';
import { blobsUnder, commitsTouching, isFolder, LOG_ARGS, parseLog, parseTrees, skillFolders, treeAt } from '../../dist/skills/history.js';
import { plainName } from '../../dist/skills/official.js';
import { onSite } from '../../dist/skills/sources.js';
import { retry, shown } from './web.mjs';

const run = promisify(execFile);

// enough history for any real skill; a folder changed more often than this keeps its newest versions
const MAX_VERSIONS = 400;
const REF = 'refs/trueorigin/head';
// ids handed to one git process. a tree is a few hundred bytes, so this stays far under the output limit
const TREES_AT_ONCE = 20_000;

/**
 * `cache`: where the clones are kept between runs. `marketplace`: the repo also ships other
 * people's plugins, which are left out and named in `others`
 */
export async function repoSkills(cache, { repo, marketplace }, company) {
  const dir = join(cache, `${repo.replace('/', '__').toLowerCase()}.git`);
  // GIT_NO_LAZY_FETCH: a missing blob is an error here, not a silent network round trip per file
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1' };
  const git = async (gitArgs, input, encoding = 'utf8') => {
    const opts = { maxBuffer: 512 * 1024 * 1024, timeout: 600_000, env, encoding };
    if (input === undefined) return (await run('git', ['--git-dir', dir, ...gitArgs], opts)).stdout;
    // execFile can't take stdin, so batch commands go through a child we write to
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['--git-dir', dir, ...gitArgs], opts, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      child.stdin.end(input);
    });
  };
  // blobs by id: no history to negotiate, so skip that round trip
  const fetchBlobs = (ids) => retry(() => git(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', ...ids]));

  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
    await git(['init', '-q', '--bare']);
    await git(['config', 'remote.origin.url', `https://github.com/${repo}`]);
    await git(['config', 'remote.origin.promisor', 'true']);
    await git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  }
  await retry(() => git(['fetch', '-q', '--no-tags', '--filter=blob:none', 'origin', `+HEAD:${REF}`]));

  // a company's own repo names the employee who wrote a plugin, so only a marketplace gets sorted by author
  const others = marketplace ? await pluginsByOthers(git, fetchBlobs, repo, company) : [];
  const theirs = (folder) => others.some(([dir]) => folder === dir || folder.startsWith(`${dir}/`));

  const history = parseLog(await git([...LOG_ARGS, REF]));
  const folders = skillFolders(history).filter((f) => !theirs(f));
  const touched = commitsTouching(history, folders, MAX_VERSIONS);

  // what each folder was at each commit that changed it, and whether it's still there
  const spec = (commit, folder) => (folder ? `${commit}:${folder}` : `${commit}^{tree}`);
  const asked = folders.flatMap((f) => [...touched.get(f).map((at) => spec(history[at].id, f)), spec(REF, f)]);
  const answers = asked.length ? (await git(['cat-file', '--batch-check'], `${asked.join('\n')}\n`)).split('\n') : [];
  let next = 0;
  const states = folders.map((folder) => {
    const commits = touched.get(folder);
    const roots = commits.map(() => treeAt(answers[next++]));
    return { folder, commits, roots, live: treeAt(answers[next++]) !== undefined };
  });
  const trees = await readTrees(git, states.flatMap((s) => s.roots.filter(Boolean)));

  const out = [];
  for (const { folder, commits, roots, live } of states) {
    const seen = new Set();
    const vs = [];
    let latest;
    for (const [i, at] of commits.entries()) {
      const tree = roots[i];
      if (!tree || seen.has(tree)) continue;
      seen.add(tree);
      const blobs = blobsUnder(trees, tree);
      const digest = folderDigest(blobs);
      if (vs.some(([d]) => d === digest)) continue; // same files, only modes changed
      vs.push([digest, history[at].date]);
      latest ??= blobs;
    }
    if (!latest) continue;
    const md = [...latest].find(([p]) => p.toLowerCase() === 'skill.md')?.[1];
    out.push({ folder, live, vs, latest, md });
  }

  // the only file contents the index needs: each latest SKILL.md, fetched in a few batches
  const texts = await readBlobs(git, fetchBlobs, out.map((s) => s.md).filter(Boolean));
  const found = out.map(({ folder, live, vs, latest, md }) => {
    const text = (md && texts.get(md)) ?? '';
    const sketch = lineSketch(text);
    return {
      path: folder,
      name: plainName(frontMatter(text).fields.get('name') ?? '') || plainName(posix.basename(folder)) || plainName(repo.split('/')[1]),
      live,
      versions: vs,
      files: Object.fromEntries([...latest].map(([p, b]) => [p, b.slice(0, 16)]).sort(([a], [b]) => (a < b ? -1 : 1))),
      lines: encodeSketch(sampleOf(sketch)),
      count: sketch.length,
    };
  });
  return { found, others };
}

/** tree id -> entries, for these trees and every folder inside them. a level of folders per round */
async function readTrees(git, roots) {
  const trees = new Map();
  let want = [...new Set(roots)];
  while (want.length) {
    for (let i = 0; i < want.length; i += TREES_AT_ONCE) {
      parseTrees(await git(['cat-file', '--batch'], `${want.slice(i, i + TREES_AT_ONCE).join('\n')}\n`, 'buffer'), trees);
    }
    const inside = new Set();
    for (const id of want) for (const e of trees.get(id) ?? []) if (isFolder(e) && !trees.has(e.id)) inside.add(e.id);
    want = [...inside];
  }
  return trees;
}

/**
 * in a marketplace repo (openai/plugins ships stripe's, figma's, anyone's), the plugin folders whose
 * manifest doesn't name the company. every manifest the repo ever had counts, so a removed plugin's
 * old skills are left out too.
 */
async function pluginsByOthers(git, fetchBlobs, repo, company) {
  const raw = await git(['log', '--first-parent', '--format=', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=AM', REF, '--', ':(glob)**/.*-plugin/plugin.json']);
  const latest = new Map(); // manifest path -> newest blob, since the log is newest first
  for (const line of raw.split('\n')) {
    const tab = line.indexOf('\t');
    if (!line.startsWith(':') || tab < 0) continue;
    const path = line.slice(tab + 1);
    if (!latest.has(path)) latest.set(path, line.slice(0, tab).split(' ')[3]);
  }
  const texts = await readBlobs(git, fetchBlobs, [...latest.values()]);
  const others = new Map();
  for (const [path, blob] of latest) {
    const dir = posix.dirname(posix.dirname(path));
    if (dir === '.' || others.has(dir)) continue; // the repo's own manifest describes the repo itself
    let m;
    try {
      m = JSON.parse(texts.get(blob) ?? '');
    } catch {
      continue;
    }
    const by = authorElse(m, repo, company);
    if (by) others.set(dir, by);
  }
  return [...others].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** who wrote the plugin, unless the manifest names the company: by name, by its site, or by the repo's owner */
function authorElse(m, repo, company) {
  const a = typeof m?.author === 'string' ? { name: m.author } : (m?.author ?? {});
  const names = [a.name, m?.interface?.developerName, typeof m?.publisher === 'string' ? m.publisher : m?.publisher?.name].filter((n) => typeof n === 'string' && n.trim());
  const links = [a.url, typeof a.email === 'string' && a.email.includes('@') ? `https://${a.email.split('@').pop()}` : undefined].filter((u) => typeof u === 'string');
  // in a marketplace, a plugin that doesn't say whose it is isn't vouched for either
  if (!names.length && !links.length) return 'another author';

  const owner = plainName(repo.split('/')[0]);
  const ours = plainName(company.company);
  const isUs = (n) => {
    const p = plainName(n);
    return p === owner || (p.length >= 3 && (p.includes(ours) || ours.includes(p)));
  };
  const ourLink = (u) => onSite(u, company.websites) || new RegExp(`^https://github\\.com/${owner}(?:/|$)`, 'i').test(u);
  if (names.some(isUs) || links.some(ourLink)) return undefined;

  return shown(names[0]) ?? 'another author';
}

/** blob id -> text. fetches what the partial clone doesn't have yet, 500 ids per request */
async function readBlobs(git, fetchBlobs, ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const check = await git(['cat-file', '--batch-check'], `${unique.join('\n')}\n`);
  const missing = check.split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]);
  for (let i = 0; i < missing.length; i += 500) await fetchBlobs(missing.slice(i, i + 500));

  const out = new Map();
  const buf = await git(['cat-file', '--batch'], `${unique.join('\n')}\n`, 'buffer');
  for (let p = 0; p < buf.length; ) {
    const nl = buf.indexOf(10, p);
    const [id, type, size] = buf.subarray(p, nl).toString().split(' ');
    if (type !== 'blob') throw new Error(`blob ${id} is ${type}`);
    out.set(id, buf.subarray(nl + 1, nl + 1 + Number(size)).toString('utf8'));
    p = nl + 1 + Number(size) + 1;
  }
  return out;
}

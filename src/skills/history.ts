// a repo's history read once, for all of its skill folders. asking git about each folder in turn
// walks the whole history every time: a collection of 18,000 skills took the index build an hour.
// pure: the build script runs git and hands the output over.

export interface Commit {
  id: string;
  /** yyyy-mm-dd, the committer's */
  date: string;
  /** what it changed, against its first parent */
  paths: string[];
}

/**
 * what parseLog reads: newest first, the main line only, each commit against its first parent.
 * -z ends every path with a NUL, which a path can't contain, so the two NULs before each commit
 * can't be written by a file name
 */
export const LOG_ARGS: readonly string[] = ['log', '--first-parent', '--diff-merges=first-parent', '-z', '--format=%x00%x00%H %cs', '--name-only', '--no-renames'];

const HEADER = /^([0-9a-f]{40,64}) (\d{4}-\d{2}-\d{2})$/;

export function parseLog(out: string): Commit[] {
  const commits: Commit[] = [];
  // empty pieces since the last one that wasn't. the output opens with a commit
  let gap = 2;
  let first = false;
  for (const piece of out.split('\0')) {
    if (piece === '') {
      gap++;
      continue;
    }
    if (gap >= 2) {
      const m = HEADER.exec(piece);
      if (!m) throw new Error(`git log: expected a commit, got ${JSON.stringify(piece.slice(0, 60))}`);
      commits.push({ id: m[1]!, date: m[2]!, paths: [] });
      first = true;
    } else {
      // git puts a newline between the commit's line and its first path
      const path = first && piece.startsWith('\n') ? piece.slice(1) : piece;
      if (path) commits.at(-1)!.paths.push(path);
      first = false;
    }
    gap = 0;
  }
  return commits;
}

const SKILL_MD = /^skill\.md$/i;
const NOT_OURS = /(?:^|\/)(?:node_modules|\.git)\//;
// folder names go to git one per line
const UNSAFE = /[\0-\x1f\x7f]/;

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** every folder that ever had a SKILL.md, sorted. '' is the repo itself */
export function skillFolders(history: readonly Commit[]): string[] {
  const folders = new Set<string>();
  for (const c of history) {
    for (const p of c.paths) if (SKILL_MD.test(baseOf(p)) && !NOT_OURS.test(p) && !UNSAFE.test(p)) folders.add(dirOf(p));
  }
  return [...folders].sort();
}

/**
 * folder -> the commits that changed something in it, as positions in `history`, newest first and
 * `most` at the most. what `git log -n most -- folder` answers, for every folder in one pass
 */
export function commitsTouching(history: readonly Commit[], folders: readonly string[], most: number): Map<string, number[]> {
  const touched = new Map<string, number[]>(folders.map((f) => [f, []]));
  // a path counts for each skill folder above it: skills can sit inside skills
  const above = new Map<string, string[]>();
  const homes = (dir: string): string[] => {
    let list = above.get(dir);
    if (!list) {
      list = dir === '' ? [] : [...homes(dirOf(dir))];
      if (touched.has(dir)) list.push(dir);
      above.set(dir, list);
    }
    return list;
  };

  history.forEach((commit, at) => {
    const hit = new Set<string>();
    for (const p of commit.paths) {
      for (const f of homes(dirOf(p))) hit.add(f);
      // a file where the folder is now: git log counts that commit too
      if (touched.has(p)) hit.add(p);
    }
    for (const f of hit) {
      const list = touched.get(f)!;
      if (list.length < most) list.push(at);
    }
  });
  return touched;
}

const TREE_LINE = /^([0-9a-f]{40,64}) tree \d+$/;

/** a line of `git cat-file --batch-check`: the tree's id, or undefined for anything else (missing, a file) */
export const treeAt = (line: string | undefined): string | undefined => TREE_LINE.exec(line ?? '')?.[1];

export interface TreeEntry {
  mode: string;
  name: string;
  id: string;
}

export const isFolder = (e: TreeEntry): boolean => e.mode === '40000';
// a submodule: a commit in another repo
const isLink = (e: TreeEntry): boolean => e.mode === '160000';

/** reads `git cat-file --batch` output into `into`: tree id -> its entries, in git's order */
export function parseTrees(out: Uint8Array, into: Map<string, TreeEntry[]>): void {
  const buf = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  for (let p = 0; p < buf.length; ) {
    const nl = buf.indexOf(10, p);
    if (nl < 0) throw new Error('git cat-file: cut short');
    const [id = '', type, size] = buf.toString('latin1', p, nl).split(' ');
    // "<name> missing" has no body
    if (size === undefined) {
      p = nl + 1;
      continue;
    }
    const end = nl + 1 + Number(size);
    if (!(end <= buf.length)) throw new Error('git cat-file: cut short');
    if (type === 'tree') into.set(id, entriesOf(buf.subarray(nl + 1, end), id.length / 2));
    p = end + 1;
  }
}

// a tree is its entries end to end: "<mode> <name>\0" and then the id as raw bytes
function entriesOf(body: Buffer, idBytes: number): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (let p = 0; p < body.length; ) {
    const space = body.indexOf(32, p);
    const nul = body.indexOf(0, space);
    if (space < 0 || nul < 0 || nul + 1 + idBytes > body.length) throw new Error('git cat-file: not a tree');
    entries.push({ mode: body.toString('latin1', p, space), name: body.toString('utf8', space + 1, nul), id: body.toString('hex', nul + 1, nul + 1 + idBytes) });
    p = nul + 1 + idBytes;
  }
  return entries;
}

/** path -> blob id for every file under a tree, as `git ls-tree -r` lists them. submodules are left out: github tarballs leave them out too */
export function blobsUnder(trees: ReadonlyMap<string, TreeEntry[]>, root: string): Map<string, string> {
  const blobs = new Map<string, string>();
  const walk = (id: string, prefix: string): void => {
    const entries = trees.get(id);
    if (!entries) throw new Error(`tree ${id} was not read`);
    for (const e of entries) {
      if (isFolder(e)) walk(e.id, `${prefix}${e.name}/`);
      else if (!isLink(e)) blobs.set(`${prefix}${e.name}`, e.id);
    }
  };
  walk(root, '');
  return blobs;
}

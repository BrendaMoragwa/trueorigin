// shared by `trueorigin scan` and the mcp scan_project tool: collect a project's dependencies,
// check them, and sort the results worst first. how it's shown is up to the caller.

import { join } from 'node:path';
import type { TrueOrigin } from '../core/engine.js';
import { byRisk, isOfficial } from '../core/policy.js';
import type { Verdict } from '../core/types.js';
import { projectDependencies, type ReadOptions } from './manifests.js';

// lockfiles run to a thousand packages, and most lookups are cache hits or tiny files
const CONCURRENCY = 8;

export interface Checked {
  input: string;
  /** manifest files that list it */
  files: string[];
  result: Verdict;
}

export interface Failed {
  input: string;
  files: string[];
  error: Error;
}

export interface ScanReport {
  /** manifest files read */
  files: string[];
  /** dependencies found, including any past the limit */
  found: number;
  /** everything checked, in manifest order */
  all: (Checked | Failed)[];
  /** not official, worst first */
  problems: Checked[];
  official: Checked[];
  failed: Failed[];
}

export interface ScanOptions extends ReadOptions {
  /** check at most this many (the rest still count in `found`) */
  limit?: number;
  /** called once the dependencies are known, before the slow part */
  onStart?: (files: readonly string[], count: number) => void;
  onProgress?: (done: number, total: number) => void;
}

/** throws ManifestError when a path isn't a project folder or dependency file */
export async function scanProjects(engine: TrueOrigin, paths: readonly string[], { limit = Infinity, onStart, onProgress, ...read }: ScanOptions = {}): Promise<ScanReport> {
  const targets = paths.length ? paths : ['.'];
  const files: string[] = [];
  const listedIn = new Map<string, string[]>();
  for (const target of targets) {
    const found = await projectDependencies(target, read);
    // with several paths, say which one each file came from
    const show = (f: string) => (targets.length > 1 ? join(target, f) : f);
    files.push(...found.files.map(show));
    for (const d of found.deps) listedIn.set(d.input, [...(listedIn.get(d.input) ?? []), ...d.files.map(show)]);
  }

  const deps = [...listedIn].slice(0, limit);
  if (deps.length) onStart?.(files, deps.length);
  return { ...(await checkListed(engine, files, deps, onProgress)), found: listedIn.size };
}

/** inputs checked under `files` (where each was listed), worst first */
export async function checkListed(engine: TrueOrigin, files: string[], listed: [input: string, files: string[]][], onProgress?: (done: number, total: number) => void): Promise<ScanReport> {
  const results = await engine.verifyMany(listed.map(([input]) => input), CONCURRENCY, onProgress);
  const all = listed.map(([input, files], i): Checked | Failed => {
    const r = results[i]!;
    return r instanceof Error ? { input, files, error: r } : { input, files, result: r };
  });
  return sortReport(files, listed.length, all);
}

function sortReport(files: string[], found: number, all: (Checked | Failed)[]): ScanReport {
  const checked = all.filter((r): r is Checked => 'result' in r);
  return {
    files,
    found,
    all,
    problems: checked.filter((r) => !isOfficial(r.result.verdict)).sort((a, b) => byRisk(a.result, b.result)),
    official: checked.filter((r) => isOfficial(r.result.verdict)),
    failed: all.filter((r): r is Failed => 'error' in r),
  };
}

// shared by `trueorigin scan` and the mcp scan_project tool: collect a project's dependencies,
// check them, and sort the results worst first. how it's shown is up to the caller.
import { join } from 'node:path';
import { byRisk, isOfficial } from '../core/policy.js';
import { projectDependencies } from './manifests.js';
// lockfiles run to a thousand packages, and most lookups are cache hits or tiny files
const CONCURRENCY = 8;
/** throws ManifestError when a path isn't a project folder or dependency file */
export async function scanProjects(engine, paths, { limit = Infinity, onStart, onProgress, ...read } = {}) {
    const targets = paths.length ? paths : ['.'];
    const files = [];
    const listedIn = new Map();
    for (const target of targets) {
        const found = await projectDependencies(target, read);
        // with several paths, say which one each file came from
        const show = (f) => (targets.length > 1 ? join(target, f) : f);
        files.push(...found.files.map(show));
        for (const d of found.deps)
            listedIn.set(d.input, [...(listedIn.get(d.input) ?? []), ...d.files.map(show)]);
    }
    const deps = [...listedIn].slice(0, limit);
    if (deps.length)
        onStart?.(files, deps.length);
    const results = await engine.verifyMany(deps.map(([input]) => input), CONCURRENCY, onProgress);
    const all = deps.map(([input, files], i) => {
        const r = results[i];
        return r instanceof Error ? { input, files, error: r } : { input, files, result: r };
    });
    const checked = all.filter((r) => 'result' in r);
    return {
        files,
        found: listedIn.size,
        all,
        problems: checked.filter((r) => !isOfficial(r.result.verdict)).sort((a, b) => byRisk(a.result.verdict, b.result.verdict)),
        official: checked.filter((r) => isOfficial(r.result.verdict)),
        failed: all.filter((r) => 'error' in r),
    };
}

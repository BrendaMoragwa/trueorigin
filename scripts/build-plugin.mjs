// builds plugin/ for the claude directory: readable js, no bundle or source maps, so its scan can read it.
// dist/, package.json, LICENSE and NOTICE in there are build output and not in git: the release workflow
// runs this and publishes the folder to the plugin branch, which the marketplace points at. what is in
// git is the manifest, the hooks, the icon and the readme, and this keeps their version in step.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const write = (f, json) => writeFileSync(f, `${JSON.stringify(json, null, 2)}\n`);
const pkg = read('package.json');

rmSync('plugin/dist', { recursive: true, force: true }); // no stale files from renamed sources
execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', 'tsconfig.plugin.json'], { stdio: 'inherit' });

// esm, plus the version the cli reports. no dependencies or lockfile, so nothing gets installed
write('plugin/package.json', { name: `${pkg.name}-plugin`, version: pkg.version, private: true, description: pkg.description, license: pkg.license, type: 'module' });
for (const f of ['LICENSE', 'NOTICE']) copyFileSync(f, `plugin/${f}`);

// the two manifests in git carry the version too (`npm version` runs this and adds them)
const manifest = 'plugin/.claude-plugin/plugin.json';
write(manifest, { ...read(manifest), version: pkg.version });
const marketplace = '.claude-plugin/marketplace.json';
const market = read(marketplace);
write(marketplace, { ...market, plugins: market.plugins.map((p) => (p.name === pkg.name ? { ...p, version: pkg.version } : p)) });

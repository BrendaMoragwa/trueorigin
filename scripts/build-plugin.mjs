// builds plugin/ for the claude directory: readable js, no bundle or source maps, so its scan can read it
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
const manifest = 'plugin/.claude-plugin/plugin.json';
write(manifest, { ...read(manifest), version: pkg.version });
for (const f of ['LICENSE', 'NOTICE']) copyFileSync(f, `plugin/${f}`);

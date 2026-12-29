// runs the compiled tests with an explicit file list. what `node --test <dir>` or a glob
// matches has changed between node versions, and a pattern that matches nothing passes silently.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = '.test-build/test';
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => `${dir}/${f}`);
if (!files.length) {
  console.error(`no test files in ${dir}`);
  process.exit(1);
}
// a test run never reads or writes the seals of the person running it
const state = mkdtempSync(join(tmpdir(), 'trueorigin-test-'));
const { status } = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, TRUEORIGIN_STATE_DIR: state } });
rmSync(state, { recursive: true, force: true });
process.exit(status ?? 1);

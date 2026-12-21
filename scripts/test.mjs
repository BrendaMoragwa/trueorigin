// runs the compiled tests with an explicit file list. `node --test <dir>` and glob arguments
// behave differently across node 20, 22 and 24, and a pattern that matches nothing passes silently.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const dir = '.test-build/test';
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => `${dir}/${f}`);
if (!files.length) {
  console.error(`no test files in ${dir}`);
  process.exit(1);
}
const { status } = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(status ?? 1);

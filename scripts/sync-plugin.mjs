// runs from `npm version`: keeps the plugin manifest and the marketplace pin on the package version,
// so a tag always installs the plugin that shipped with it
import { readFileSync, writeFileSync } from 'node:fs';

const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const write = (f, json) => writeFileSync(f, `${JSON.stringify(json, null, 2)}\n`);

const { name, version } = read('package.json');

const plugin = read('.claude-plugin/plugin.json');
write('.claude-plugin/plugin.json', { ...plugin, version });

const market = read('.claude-plugin/marketplace.json');
const entry = market.plugins.find((p) => p.name === name);
if (entry?.source?.source !== 'npm') throw new Error(`marketplace.json has no npm entry for ${name}`);
entry.source.version = version;
write('.claude-plugin/marketplace.json', market);

// which file names are dependency files. kept apart from the parsers so the hook can turn away
// an edit to any other file without loading them.

import { basename } from 'node:path';

export const REQUIREMENTS = /^requirements[\w.-]*\.(?:txt|in)$/i;
export const DOTNET_PROJECT = /\.(?:cs|fs|vb)proj$/i;
const FIXED = new Set(['package.json', 'pyproject.toml', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'libs.versions.toml', 'packages.config', 'Directory.Packages.props']);

export const isManifest = (file: string): boolean => {
  const name = basename(file);
  return FIXED.has(name) || REQUIREMENTS.test(name) || DOTNET_PROJECT.test(name);
};

import type { RepoRef } from './types.js';

// all the repository url styles that show up in package.json files:
// git+https, git+ssh, git://, git@github.com:x/y, github:x/y, plain x/y
const GITHUB_URL =
  /^(?:git\+)?(?:(?:https?|git|ssh):\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com[:/]([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9._-]+?)(?:\.git)?\/?(?:[/#?].*)?$/i;
const SHORTHAND = /^(?:github:)?([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9._-]+?)(?:\.git)?(?:#.*)?$/i;

export function parseRepoUrl(input: string, directory?: string): RepoRef | undefined {
  const s = input.trim();
  const m = GITHUB_URL.exec(s) ?? SHORTHAND.exec(s);
  if (!m?.[1] || !m[2] || m[2] === '.' || m[2] === '..') return undefined;
  const ref: RepoRef = { owner: m[1].toLowerCase(), repo: m[2].toLowerCase() };
  const path = directory?.replace(/^\.?\/+|\/+$/g, '');
  if (path && !path.split('/').includes('..')) ref.path = path;
  return ref;
}

export function sameRepo(a: RepoRef | undefined, b: RepoRef | undefined): boolean {
  return !!a && !!b && a.owner === b.owner && a.repo === b.repo;
}

export function repoSlug(r: RepoRef): string {
  return `${r.owner}/${r.repo}`;
}

export function repoDisplay(r: RepoRef): string {
  return `github.com/${repoSlug(r)}`;
}

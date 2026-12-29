// how big the published index may get, and who gives way when it's full. a check opens the whole
// index, so every MB is download, time and memory on each one (docs/adr/0005)

import type { SourceKind } from '../core/types.js';

/** the most a checker downloads */
export const INDEX_MAX_BYTES = 32 * 1024 * 1024;
/** the most the build publishes. below the limit above, so it can be raised without a release: checkers already out there take it */
export const INDEX_BUDGET = 24 * 1024 * 1024;

export interface Weighed {
  kind: SourceKind;
  /** what the repo adds to the index */
  bytes: number;
  /** community repos only */
  stars: number;
}

/**
 * which repos go in when not everything fits. company and directory repos always do. community
 * repos get `community` bytes between them, or what's left of the budget if that is less, most
 * starred first; one too big for the room left is passed over, and a smaller one after it can still
 * get in. undefined: the others alone are over the budget
 */
export function withinBudget(repos: readonly Weighed[], budget: number, community = Infinity): boolean[] | undefined {
  let room = budget;
  for (const r of repos) if (r.kind !== 'community') room -= r.bytes;
  if (room < 0) return undefined;
  room = Math.min(room, community);

  const keep = repos.map((r) => r.kind !== 'community');
  const byStars = repos.flatMap((r, i) => (r.kind === 'community' ? [i] : [])).sort((a, b) => repos[b]!.stars - repos[a]!.stars || a - b);
  for (const i of byStars) {
    const { bytes } = repos[i]!;
    if (bytes > room) continue;
    room -= bytes;
    keep[i] = true;
  }
  return keep;
}

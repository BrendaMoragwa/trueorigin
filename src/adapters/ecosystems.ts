// https://packages.ecosyste.ms: free, no key, 5000 req/h. used for single-package facts only.
// its "which packages claim this repo" lookup is not used on purpose: squatters claim real
// repos too (rwquests, requesr -> psf/requests), so it can't confirm anything.

import type { Downloads, HttpClient } from '../core/types.js';
import { getJson } from './http.js';

const BASE = 'https://packages.ecosyste.ms/api/v1/registries';
const REGISTRY = { pypi: 'pypi.org', cargo: 'crates.io' } as const;

interface PackageJson {
  downloads?: number | null;
  downloads_period?: string | null;
  status?: string | null;
}

export interface EcoPackage {
  downloads?: Downloads;
  /** registry took the name down */
  removed: boolean;
}

export class Ecosystems {
  constructor(private readonly http: HttpClient) {}

  async package(registry: keyof typeof REGISTRY, name: string): Promise<EcoPackage | undefined> {
    const j = await getJson<PackageJson>(this.http, `${BASE}/${REGISTRY[registry]}/packages/${encodeURIComponent(name)}`);
    if (!j) return undefined;
    // only "last-month" is comparable across packages; "total" mixes in a project's whole history
    const downloads = j.downloads && j.downloads_period === 'last-month' ? { count: j.downloads, period: 'month' as const } : undefined;
    return { removed: j.status === 'removed', ...(downloads && { downloads }) };
  }
}

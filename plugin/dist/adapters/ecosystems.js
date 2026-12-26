// https://packages.ecosyste.ms: free, no key, 5000 req/h. used for single-package facts only.
// its "which packages claim this repo" lookup is not used on purpose: squatters claim real
// repos too (rwquests, requesr -> psf/requests), so it can't confirm anything.
import { getJson } from './http.js';
const BASE = 'https://packages.ecosyste.ms/api/v1/registries';
const REGISTRY = { pypi: 'pypi.org', cargo: 'crates.io' };
export class Ecosystems {
    http;
    constructor(http) {
        this.http = http;
    }
    async package(registry, name) {
        const j = await getJson(this.http, `${BASE}/${REGISTRY[registry]}/packages/${encodeURIComponent(name)}`);
        if (!j)
            return undefined;
        // only "last-month" is comparable across packages; "total" mixes in a project's whole history
        const downloads = j.downloads && j.downloads_period === 'last-month' ? { count: j.downloads, period: 'month' } : undefined;
        return { removed: j.status === 'removed', ...(downloads && { downloads }) };
    }
}

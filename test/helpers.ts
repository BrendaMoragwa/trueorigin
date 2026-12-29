import type { HttpClient, HttpResult } from '../src/core/types.js';

export type Route = (url: URL) => unknown;

// route returns: json value -> 200, number -> that status, undefined -> 404
export class FakeHttp implements HttpClient {
  readonly calls: string[] = [];
  constructor(private readonly route: Route) {}

  async get(url: string): Promise<HttpResult> {
    this.calls.push(url);
    const r = this.route(new URL(url));
    if (r === undefined) return { status: 404, body: '{"error":"not found"}' };
    if (typeof r === 'number') return { status: r, body: '' };
    if (typeof r === 'string') return { status: 200, body: r }; // raw files like pyproject.toml
    return { status: 200, body: JSON.stringify(r) };
  }

  async status(url: string): Promise<number> {
    return (await this.get(url)).status;
  }
}

// keys are host+path. the downloads api is answered from the `downloads` map.
export function router(routes: Record<string, unknown>, downloads: Record<string, number> = {}): Route {
  return (u) => {
    if (u.hostname === 'api.npmjs.org') {
      const names = decodeURIComponent(u.pathname.replace('/downloads/point/last-week/', '')).split(',');
      if (names.length === 1) return downloads[names[0]!] === undefined ? undefined : { downloads: downloads[names[0]!] };
      return Object.fromEntries(names.map((n) => [n, downloads[n] === undefined ? null : { downloads: downloads[n] }]));
    }
    return routes[`${u.hostname}${u.pathname}`];
  };
}

export const manifest = (name: string, repo?: string, extra: Record<string, unknown> = {}) => ({
  name,
  version: '1.0.0',
  ...(repo && { repository: { type: 'git', url: `git+https://github.com/${repo}.git` } }),
  ...extra,
});

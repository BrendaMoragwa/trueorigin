import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertAllowed, FetchHttpClient } from '../src/adapters/http.js';

function fakeFetch(handler: (url: URL, init: RequestInit) => Response) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fn = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, headers: init.headers as Record<string, string> });
    return handler(url, init);
  }) as typeof fetch;
  return { fn, seen };
}

describe('http hardening', () => {
  it('allows only fixed HTTPS API hosts', () => {
    assert.doesNotThrow(() => assertAllowed(new URL('https://registry.npmjs.org/x')));
    for (const bad of ['http://registry.npmjs.org/x', 'https://evil.com/', 'https://registry.npmjs.org:8443/x', 'https://u:p@api.github.com/', 'https://169.254.169.254/']) {
      assert.throws(() => assertAllowed(new URL(bad)), bad);
    }
  });

  it('sends the GitHub token to api.github.com only', async () => {
    const { fn, seen } = fakeFetch(() => new Response('{}'));
    const http = new FetchHttpClient({ fetch: fn, githubToken: 'secret' });
    await http.get('https://api.github.com/repos/a/b');
    await http.get('https://raw.githubusercontent.com/a/b/HEAD/package.json');
    assert.equal(seen[0]?.headers.authorization, 'Bearer secret');
    assert.equal(seen[1]?.headers.authorization, undefined);
  });

  it('goes on without a GitHub token that is refused, and stops sending it', async () => {
    const { fn, seen } = fakeFetch((_, init) => ((init.headers as Record<string, string>).authorization ? new Response('{}', { status: 401 }) : new Response('{"ok":1}')));
    const http = new FetchHttpClient({ fetch: fn, githubToken: 'expired' });
    assert.deepEqual(await http.get('https://api.github.com/repos/a/b'), { status: 200, body: '{"ok":1}' });
    await http.get('https://api.github.com/repos/a/c');
    assert.deepEqual(seen.map((s) => s.headers.authorization), ['Bearer expired', undefined, undefined]);
  });

  it('refuses redirects to non-allowlisted hosts', async () => {
    const { fn } = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://evil.com/steal' } }));
    await assert.rejects(new FetchHttpClient({ fetch: fn }).get('https://api.github.com/repos/a/b'), /non-allowlisted/);
  });

  it('checks tarball downloads against the same list, before connecting', async () => {
    const http = new FetchHttpClient();
    for (const bad of ['https://evil.com/x.tar.gz', 'http://codeload.github.com/a/b/tar.gz/HEAD']) {
      await assert.rejects(http.getStream(bad, 1024), /non-allowlisted/, bad);
    }
  });

  it('caps response size', async () => {
    const { fn } = fakeFetch(() => new Response('x'.repeat(2048)));
    await assert.rejects(new FetchHttpClient({ fetch: fn, maxBytes: 1024 }).get('https://api.deps.dev/v3/x'), /exceeded/);
  });

  it('takes a higher cap for one request, and keeps the usual one for the rest', async () => {
    const { fn } = fakeFetch(() => new Response('x'.repeat(2048)));
    const http = new FetchHttpClient({ fetch: fn, maxBytes: 1024 });
    assert.equal((await http.get('https://raw.githubusercontent.com/a/b/HEAD/big.json', 4096)).body.length, 2048);
    await assert.rejects(http.get('https://raw.githubusercontent.com/a/b/HEAD/big.json', 2047), /exceeded 2047/);
    await assert.rejects(http.get('https://raw.githubusercontent.com/a/b/HEAD/other.json'), /exceeded 1024/);
  });

  it('takes a longer timeout for one request, which covers the body as well', async () => {
    // half the body at once and the rest later, unless the request is given up on first
    const text = (s: string) => new TextEncoder().encode(s);
    const { fn } = fakeFetch((_, init) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(text('ab'));
        const rest = setTimeout(() => {
          c.enqueue(text('cd'));
          c.close();
        }, 300);
        init.signal!.addEventListener('abort', () => {
          clearTimeout(rest);
          c.error(init.signal!.reason);
        });
      },
    })));
    const http = new FetchHttpClient({ fetch: fn, timeoutMs: 30 });
    await assert.rejects(http.get('https://api.deps.dev/v3/slow'), { name: 'TimeoutError' });
    assert.equal((await http.get('https://api.deps.dev/v3/slow', undefined, 20_000)).body, 'abcd');
  });

  it('tries once more when the connection breaks off, and only once', async () => {
    const timeout = new DOMException('aborted due to timeout', 'TimeoutError');
    const failing = (times: number, error: Error) => {
      let left = times;
      return fakeFetch(() => {
        if (left-- > 0) throw error;
        return new Response('{}');
      });
    };
    const get = (fn: typeof fetch, timeoutMs?: number) => new FetchHttpClient({ fetch: fn, retryDelaysMs: [0, 0] }).get('https://api.deps.dev/v3/x', undefined, timeoutMs);
    for (const error of [new TypeError('fetch failed'), timeout]) {
      const once = failing(1, error);
      assert.equal((await get(once.fn)).status, 200);
      const down = failing(9, error);
      await assert.rejects(get(down.fn), error);
      assert.deepEqual([once.seen.length, down.seen.length], [2, 2]);
    }
    // the long timeout of a big file leaves no time for a second one
    const slow = failing(1, timeout);
    await assert.rejects(get(slow.fn, 25_000), timeout);
    assert.equal(slow.seen.length, 1);
    const cut = failing(1, new TypeError('terminated'));
    assert.equal((await get(cut.fn, 25_000)).status, 200);
  });

  it('dedupes concurrent identical requests', async () => {
    const { fn, seen } = fakeFetch(() => new Response('{}'));
    const http = new FetchHttpClient({ fetch: fn });
    await Promise.all([http.get('https://api.deps.dev/v3/a'), http.get('https://api.deps.dev/v3/a')]);
    assert.equal(seen.length, 1);
  });
});

describe('http retries', () => {
  const statuses = (...codes: number[]) => {
    let i = 0;
    return fakeFetch(() => new Response('{}', { status: codes[Math.min(i++, codes.length - 1)]! }));
  };
  const url = 'https://api.npmjs.org/downloads/point/last-week/a,b';

  it('retries a 429 or 5xx, then returns the answer', async () => {
    const { fn, seen } = statuses(429, 503, 200);
    assert.equal((await new FetchHttpClient({ fetch: fn, retryDelaysMs: [0, 0] }).get(url)).status, 200);
    // a connection blip before the 429s doesn't use up one of their retries
    let blip = true;
    const bumpy = fakeFetch(() => {
      if (blip) {
        blip = false;
        throw new TypeError('fetch failed');
      }
      return new Response('{}', { status: bumpy.seen.length < 4 ? 429 : 200 });
    });
    assert.equal((await new FetchHttpClient({ fetch: bumpy.fn, retryDelaysMs: [0, 0] }).get(url)).status, 200);
    assert.equal(bumpy.seen.length, 4);
    assert.equal(seen.length, 3);
  });

  it('gives up after the last retry, and never retries a 404 or 403', async () => {
    const busy = statuses(429);
    assert.equal((await new FetchHttpClient({ fetch: busy.fn, retryDelaysMs: [0, 0] }).get(url)).status, 429);
    assert.equal(busy.seen.length, 3);
    for (const code of [404, 403]) {
      const { fn, seen } = statuses(code);
      await new FetchHttpClient({ fetch: fn, retryDelaysMs: [0, 0] }).get(url);
      assert.equal(seen.length, 1, String(code));
    }
  });

  it('fails fast when Retry-After asks for a long wait (github hourly limits)', async () => {
    const { fn, seen } = fakeFetch(() => new Response('{}', { status: 429, headers: { 'retry-after': '3600' } }));
    assert.equal((await new FetchHttpClient({ fetch: fn, retryDelaysMs: [0, 0] }).get(url)).status, 429);
    assert.equal(seen.length, 1);
  });
});

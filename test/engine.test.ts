import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALLOWED_HOSTS } from '../src/adapters/http.js';
import { createTrueOrigin } from '../src/index.js';
import { FakeHttp, manifest, router } from './helpers.js';

const raw = (repo: string, name: string) => ({ [`raw.githubusercontent.com/${repo}/HEAD/package.json`]: { name } });

describe('engine (fake network)', () => {
  it('verifies an official signed package', async () => {
    const http = new FakeHttp(
      router(
        {
          'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
          'api.deps.dev/v3/systems/npm/packages/axios/versions/1.0.0': {
            slsaProvenances: [{ sourceRepository: 'https://github.com/axios/axios', verified: true }],
          },
          ...raw('axios/axios', 'axios'),
        },
        { axios: 1e8 },
      ),
    );
    const v = await createTrueOrigin({ http }).verify('axios');
    assert.equal(v.verdict, 'VERIFIED_OFFICIAL');
    assert.equal(v.schemaVersion, '1');
    assert.equal(v.subject, 'pkg:npm/axios');
    // nothing outside the allowlist
    for (const c of http.calls) assert.ok(ALLOWED_HOSTS.has(new URL(c).hostname), c);
  });

  it("catches a package that borrows another project's repo", async () => {
    const http = new FakeHttp(
      router(
        {
          'registry.npmjs.org/axios-pro/latest': manifest('axios-pro', 'axios/axios'),
          'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
          ...raw('axios/axios', 'axios'),
        },
        { 'axios-pro': 40, axios: 1e8 },
      ),
    );
    const v = await createTrueOrigin({ http }).verify('axios-pro');
    assert.equal(v.verdict, 'IMPERSONATION');
    assert.equal(v.canonical, 'pkg:npm/axios');
  });

  it('flags a typosquat and names the real package', async () => {
    const http = new FakeHttp(
      router({ 'registry.npmjs.org/axois/latest': manifest('axois', 'evil/axois'), ...raw('evil/axois', 'axois') }, { axois: 50, axios: 1e8 }),
    );
    const v = await createTrueOrigin({ http }).verify('axois');
    assert.equal(v.verdict, 'SUSPICIOUS');
    assert.equal(v.canonical, 'pkg:npm/axios');
  });

  it('reports versions that do not exist instead of checking latest', async () => {
    const http = new FakeHttp(router({ 'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios', { version: '1.22.0' }) }, { axios: 1e8 }));
    const v = await createTrueOrigin({ http }).verify('axios@99.0.0');
    assert.equal(v.verdict, 'NOT_FOUND');
    assert.match(v.summary, /Version "99.0.0" of "axios" doesn't exist. The latest is "1.22.0"/);
    assert.equal(v.canonical, 'pkg:npm/axios');
  });

  it('still accepts ranges and dist-tags (they resolve to other versions on purpose)', async () => {
    const http = new FakeHttp(router({ 'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios', { version: '1.22.0' }) }, { axios: 1e8 }));
    for (const spec of ['axios@^1.0.0', 'axios@latest']) assert.notEqual((await createTrueOrigin({ http }).verify(spec)).verdict, 'NOT_FOUND', spec);
  });

  it('reports missing pypi and cargo versions too', async () => {
    const http = new FakeHttp(
      router({
        'pypi.org/pypi/requests/json': { info: { name: 'requests', version: '2.32.3' } },
        'crates.io/api/v1/crates/serde': { crate: { name: 'serde', max_stable_version: '1.0.230' } },
      }),
    );
    const engine = createTrueOrigin({ http });
    assert.equal((await engine.verify('pypi:requests==99.0')).verdict, 'NOT_FOUND');
    assert.equal((await engine.verify('cargo:serde@99.0.0')).verdict, 'NOT_FOUND');
  });

  it('reports hallucinated packages as NOT_FOUND', async () => {
    const v = await createTrueOrigin({ http: new FakeHttp(router({})) }).verify('react-ai-chat-uix');
    assert.equal(v.verdict, 'NOT_FOUND');
  });

  it('catches a GitHub copy claiming a real package', async () => {
    const http = new FakeHttp(
      router({
        'api.github.com/repos/evil/axios': { full_name: 'evil/axios', fork: false, stargazers_count: 3, owner: { type: 'User' } },
        'api.github.com/repos/axios/axios': { full_name: 'axios/axios', fork: false },
        'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
        ...raw('evil/axios', 'axios'),
      }),
    );
    const v = await createTrueOrigin({ http }).verify('https://github.com/evil/axios');
    assert.equal(v.verdict, 'IMPERSONATION');
    assert.equal(v.canonical, 'pkg:github/axios/axios');
  });

  it('flags repos whose name is a variant of a popular package', async () => {
    for (const name of ['axois', 'axios-official', 'axioshq']) {
      const http = new FakeHttp(
        router(
          {
            [`api.github.com/repos/someone/${name}`]: { full_name: `someone/${name}`, fork: false, stargazers_count: 4, owner: { type: 'User' } },
            'api.github.com/repos/axios/axios': { full_name: 'axios/axios', fork: false },
            'registry.npmjs.org/axios/latest': manifest('axios', 'axios/axios'),
          },
          { axios: 1e8 },
        ),
      );
      const v = await createTrueOrigin({ http }).verify(`https://github.com/someone/${name}`);
      assert.equal(v.verdict, 'SUSPICIOUS', name);
      assert.equal(v.canonical, 'pkg:github/axios/axios', name);
      // npm bulk lookup should settle it before the rate limited search api
      assert.ok(!http.calls.some((c) => c.includes('/search/')), name);
    }
  });

  it("leaves generic names alone when the package lives in a differently named repo", async () => {
    const http = new FakeHttp(
      router(
        {
          'api.github.com/repos/someone/config': { full_name: 'someone/config', fork: false, stargazers_count: 2, owner: { type: 'User' } },
          'registry.npmjs.org/config/latest': manifest('config', 'node-config/node-config'),
        },
        { config: 5e6 },
      ),
    );
    const v = await createTrueOrigin({ http }).verify('https://github.com/someone/config');
    assert.equal(v.verdict, 'UNKNOWN');
  });

  it('flags repos named after another repo address (any language)', async () => {
    const http = new FakeHttp(
      router({
        'api.github.com/repos/someone/https-github.com-berriai-litellm': { full_name: 'someone/https-github.com-BerriAI-litellm', fork: false, owner: { type: 'User' } },
        'api.github.com/repos/berriai/litellm': { full_name: 'BerriAI/litellm', fork: false },
      }),
    );
    const v = await createTrueOrigin({ http }).verify('https://github.com/someone/https-github.com-BerriAI-litellm');
    assert.equal(v.verdict, 'SUSPICIOUS');
    assert.equal(v.strength, 'strong');
    assert.equal(v.canonical, 'pkg:github/berriai/litellm');
  });

  it("ignores an embedded address that doesn't point at a real repo", async () => {
    const http = new FakeHttp(
      router({ 'api.github.com/repos/me/github.com-notes-stuff': { full_name: 'me/github.com-notes-stuff', fork: false, owner: { type: 'User' } } }),
    );
    const v = await createTrueOrigin({ http }).verify('https://github.com/me/github.com-notes-stuff');
    assert.equal(v.verdict, 'UNKNOWN');
  });

  it('reports strength, not a made-up percentage', async () => {
    const v = await createTrueOrigin({ http: new FakeHttp(router({})) }).verify('react-ai-chat-uix');
    assert.equal(v.strength, 'strong');
    assert.ok(!('confidence' in v));
  });

  describe('other languages', () => {
    const litellmRepo = { full_name: 'BerriAI/litellm', fork: false, stargazers_count: 65000, created_at: '2023-07-27T00:00:00Z', owner: { type: 'Organization' } };
    const litellmPypi = { info: { name: 'litellm', version: '1.0.0', project_urls: { Homepage: 'https://litellm.ai', Repository: 'https://github.com/BerriAI/litellm' } } };

    it('confirms a python repo through pyproject.toml + PyPI', async () => {
      const http = new FakeHttp(
        router({
          'api.github.com/repos/berriai/litellm': litellmRepo,
          'raw.githubusercontent.com/berriai/litellm/HEAD/pyproject.toml': '[project]\nname = "litellm"\nversion = "1.0.0"\n',
          'pypi.org/pypi/litellm/json': litellmPypi,
        }),
      );
      const v = await createTrueOrigin({ http }).verify('https://github.com/BerriAI/litellm');
      assert.equal(v.verdict, 'LIKELY_OFFICIAL');
      assert.match(v.summary, /PyPI "litellm"/);
    });

    it('checks pypi packages', async () => {
      const http = new FakeHttp(
        router({
          'pypi.org/pypi/litellm/json': litellmPypi,
          'raw.githubusercontent.com/berriai/litellm/HEAD/pyproject.toml': '[project]\nname = "litellm"\n',
        }),
      );
      const v = await createTrueOrigin({ http }).verify('pypi:litellm');
      assert.equal(v.verdict, 'LIKELY_OFFICIAL');
      assert.equal(v.subject, 'pkg:pypi/litellm');
    });

    it('finds crate names inside cargo workspaces', async () => {
      const http = new FakeHttp(
        router({
          'crates.io/api/v1/crates/serde': { crate: { name: 'serde', max_stable_version: '1.0.0', repository: 'https://github.com/serde-rs/serde' } },
          'raw.githubusercontent.com/serde-rs/serde/HEAD/Cargo.toml': '[workspace]\nmembers = ["serde"]\n',
          'raw.githubusercontent.com/serde-rs/serde/HEAD/serde/Cargo.toml': '[package]\nname = "serde"\n',
        }),
      );
      const v = await createTrueOrigin({ http }).verify('cargo:serde');
      assert.equal(v.verdict, 'LIKELY_OFFICIAL');
    });

    const topPypi = { 'hugovk.dev/top-pypi-packages/top-pypi-packages.min.json': { rows: [{ project: 'requests', download_count: 1.4e9 }, { project: 'litellm', download_count: 9e6 }] } };
    const topCrates = { 'crates.io/api/v1/crates': { crates: [{ name: 'tokio', recent_downloads: 3e8 }] } };

    it('catches pypi typosquats using the top packages list', async () => {
      const http = new FakeHttp(router({ ...topPypi, 'pypi.org/pypi/reqeusts/json': { info: { name: 'reqeusts', version: '0.1', project_urls: { Source: 'https://github.com/evil/reqeusts' } } } }));
      const v = await createTrueOrigin({ http }).verify('pypi:reqeusts');
      assert.equal(v.verdict, 'SUSPICIOUS');
      assert.equal(v.canonical, 'pkg:pypi/requests');
    });

    it('catches any one-letter slip against the popular list (missing consonant)', async () => {
      const v = await createTrueOrigin({ http: new FakeHttp(router(topPypi)) }).verify('pypi:requets');
      assert.equal(v.canonical, 'pkg:pypi/requests');
    });

    it('says when pypi took a name down', async () => {
      const http = new FakeHttp(router({ ...topPypi, 'packages.ecosyste.ms/api/v1/registries/pypi.org/packages/reqeusts': { status: 'removed', downloads: 0 } }));
      const v = await createTrueOrigin({ http }).verify('pypi:reqeusts');
      assert.equal(v.verdict, 'NOT_FOUND');
      assert.match(v.summary, /taken down by PyPI/);
      assert.equal(v.canonical, 'pkg:pypi/requests');
    });

    it('suggests the real crate for a misspelled one', async () => {
      const v = await createTrueOrigin({ http: new FakeHttp(router(topCrates)) }).verify('cargo:tokoi');
      assert.equal(v.verdict, 'NOT_FOUND');
      assert.equal(v.canonical, 'pkg:cargo/tokio');
    });

    it('widely used python packages without a repo link are LIKELY, not UNKNOWN', async () => {
      const http = new FakeHttp(router({ ...topPypi, 'pypi.org/pypi/litellm/json': { info: { name: 'litellm', version: '1.0' } } }));
      const v = await createTrueOrigin({ http }).verify('pypi:litellm');
      assert.equal(v.verdict, 'LIKELY_OFFICIAL');
    });

    it('flags a copy of a popular python project', async () => {
      const http = new FakeHttp(
        router({
          'api.github.com/repos/someone/litellm': { full_name: 'someone/litellm', fork: false, stargazers_count: 1, owner: { type: 'User' } },
          'api.github.com/repos/berriai/litellm': litellmRepo,
          'pypi.org/pypi/litellm/json': litellmPypi,
          'api.deps.dev/v3/projects/github.com%2Fberriai%2Flitellm': { starsCount: 65000 },
        }),
      );
      const v = await createTrueOrigin({ http }).verify('https://github.com/someone/litellm');
      assert.equal(v.verdict, 'SUSPICIOUS');
      assert.equal(v.canonical, 'pkg:github/berriai/litellm');
    });

    it('does not flag a small project that happens to share a pypi name', async () => {
      const http = new FakeHttp(
        router({
          'api.github.com/repos/me/notes': { full_name: 'me/notes', fork: false, stargazers_count: 0, owner: { type: 'User' } },
          'pypi.org/pypi/notes/json': { info: { name: 'notes', project_urls: { Source: 'https://github.com/other/notes' } } },
          'api.deps.dev/v3/projects/github.com%2Fother%2Fnotes': { starsCount: 12 },
        }),
      );
      const v = await createTrueOrigin({ http }).verify('https://github.com/me/notes');
      assert.equal(v.verdict, 'UNKNOWN');
    });
  });

  it('surfaces partial failures instead of hiding them', async () => {
    const http = new FakeHttp((u) =>
      u.hostname === 'api.deps.dev' ? 500 : router({ 'registry.npmjs.org/x/latest': manifest('x', 'me/x'), ...raw('me/x', 'x') }, { x: 10 })(u),
    );
    const v = await createTrueOrigin({ http }).verify('x');
    assert.equal(v.verdict, 'LIKELY_OFFICIAL');
    assert.ok(v.evidence.some((e) => e.check === 'lookup' && e.result === 'warn'));
  });

  it('propagates registry outages rather than guessing', async () => {
    await assert.rejects(createTrueOrigin({ http: new FakeHttp(() => 503) }).verify('axios'));
  });
});

describe('request budget', () => {
  const count = (http: FakeHttp, host: string) => http.calls.filter((c) => new URL(c).hostname === host).length;

  it('batches a whole dependency list into one downloads call when the deps are popular', async () => {
    const names = ['react', 'lodash', 'express'];
    const routes = Object.fromEntries(names.flatMap((n) => [[`registry.npmjs.org/${n}/latest`, manifest(n, `${n}/${n}`)]]));
    const http = new FakeHttp(router(routes, Object.fromEntries(names.map((n) => [n, 2e8]))));
    const results = await createTrueOrigin({ http }).verifyMany(names);
    assert.ok(results.every((r) => !(r instanceof Error)));
    // one bulk call for all three; nothing on npm is even 10x bigger, so no typo lookups
    assert.equal(count(http, 'api.npmjs.org'), 1);
  });

  it('a javascript repo that npm vouches for never touches the other registries', async () => {
    const http = new FakeHttp(
      router({
        'api.github.com/repos/me/tool': { full_name: 'me/tool', fork: false, language: 'JavaScript', owner: { type: 'User' } },
        'raw.githubusercontent.com/me/tool/HEAD/package.json': { name: 'tool' },
        'registry.npmjs.org/tool/latest': manifest('tool', 'me/tool'),
      }),
    );
    assert.equal((await createTrueOrigin({ http }).verify('https://github.com/me/tool')).verdict, 'LIKELY_OFFICIAL');
    for (const host of ['pypi.org', 'crates.io', 'rubygems.org', 'repo.packagist.org']) assert.equal(count(http, host), 0, host);
  });

  it('an unsettled repo is checked everywhere, whatever language it claims', async () => {
    // the owner picks the language, so it can't be allowed to switch checks off
    const http = new FakeHttp(router({ 'api.github.com/repos/gin-gonic/gin': { full_name: 'gin-gonic/gin', fork: false, language: 'Go', stargazers_count: 89000, created_at: '2014-06-16T00:00:00Z', owner: { type: 'Organization' } } }));
    const v = await createTrueOrigin({ http }).verify('https://github.com/gin-gonic/gin');
    assert.equal(v.verdict, 'LIKELY_OFFICIAL');
    for (const host of ['api.npmjs.org', 'pypi.org', 'crates.io']) assert.ok(count(http, host) > 0, host);
  });

  it('still asks every registry when the language is unknown', async () => {
    const http = new FakeHttp(router({ 'api.github.com/repos/me/thing': { full_name: 'me/thing', fork: false, language: null, owner: { type: 'User' } } }));
    await createTrueOrigin({ http }).verify('https://github.com/me/thing');
    assert.ok(count(http, 'pypi.org') > 0 && count(http, 'crates.io') > 0);
  });
});

describe('npm staged publishing', () => {
  it("says a brand-new upload is still being processed instead of a vague can't confirm", async () => {
    // what npm showed for trueorigin itself in the minutes after its first publish
    const http = new FakeHttp(router({ 'registry.npmjs.org/newpkg/latest': { name: 'newpkg', version: '0.0.0-stage' } }, { newpkg: 0 }));
    const v = await createTrueOrigin({ http }).verify('newpkg');
    assert.equal(v.verdict, 'UNKNOWN');
    assert.match(v.summary, /still processing/);
  });

  it('still flags a staged typosquat', async () => {
    const http = new FakeHttp(router({ 'registry.npmjs.org/axois/latest': { name: 'axois', version: '0.0.0-stage' } }, { axios: 1.5e8 }));
    assert.equal((await createTrueOrigin({ http }).verify('axois')).verdict, 'SUSPICIOUS');
  });
});

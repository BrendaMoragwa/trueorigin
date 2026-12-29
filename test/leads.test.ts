// finding companies to add to the list: what a lead page mentions, which of a site's pages to read,
// and what gets written once both proofs hold
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { leadProblems, linksOn, listsDigests, repoShape, reposIn, withSources, worthReading } from '../src/skills/leads.js';
import { sourceProblems, type SourceList } from '../src/skills/sources.js';

describe('leads.json', () => {
  const good = JSON.parse(readFileSync('data/skills/leads.json', 'utf8'));

  it('passes its own rules', () => {
    assert.deepEqual(leadProblems(good), []);
  });

  it('catches a file that would send the search somewhere odd', () => {
    assert.ok(leadProblems({ ...good, lists: [] }).some((p) => p.includes('"lists"')));
    assert.ok(leadProblems({ ...good, lists: [{ url: 'http://plain.example/list' }] }).some((p) => p.includes('https')));
    // the key goes into a pattern, so it has to be a plain word
    assert.ok(leadProblems({ ...good, lists: [{ url: 'https://a.example/', key: 'repo"|.*' }] }).some((p) => p.includes('"key"')));
    assert.ok(leadProblems({ ...good, site: { ...good.site, hosts: ['evil.example/'] } }).some((p) => p.includes('"hosts"')));
    assert.ok(leadProblems({ ...good, site: { ...good.site, files: ['../x'] } }).some((p) => p.includes('"files"')));
    assert.ok(leadProblems({ ...good, site: { ...good.site, max_pages: 0 } }).some((p) => p.includes('"max_pages"')));
    assert.ok(leadProblems({ ...good, max_files: undefined }).some((p) => p.includes('"max_files"')));
    assert.ok(leadProblems({ ...good, min_skill_percent: 101 }).some((p) => p.includes('"min_skill_percent"')));
    assert.ok(leadProblems(null).length > 0);
  });
});

describe('repos a lead page mentions', () => {
  it('reads links, clone addresses and links kept in embedded json', () => {
    const page = 'See https://github.com/Acme/Skills/tree/main/pdf and github.com/acme/tools. Clone https://github.com/beta/kit.git {"href":"https:\\/\\/github.com\\/gamma\\/agent-skills"}';
    assert.deepEqual(reposIn(page), ['acme/skills', 'acme/tools', 'beta/kit', 'gamma/agent-skills']);
  });

  it('reads the key a directory keeps its repos under, and only that key', () => {
    const page = '{\\"owner\\":\\"acme\\",\\"repos\\":[{\\"repo\\":\\"acme/skills\\",\\"name\\":\\"x/y\\"}]} {"repo": "beta/kit"}';
    assert.deepEqual(reposIn(page, 'repo'), ['acme/skills', 'beta/kit']);
    assert.deepEqual(reposIn(page), []);
  });

  it('leaves out what is not a repo', () => {
    assert.deepEqual(reposIn('https://github.com/orgs/acme/people https://github.com/sponsors/someone/x https://gist.github.com/someone/abc123 https://raw.githubusercontent.com/acme/skills/HEAD/a.md'), []);
    // a longer host that ends in github.com is somebody else's site
    assert.deepEqual(reposIn('https://notgithub.com/acme/skills https://my-github.com/acme/skills'), []);
  });
});

describe('pages on the company site', () => {
  const sites = ['acme.com'];

  it('keeps the links on the company site and drops the rest', () => {
    const text = 'Docs: https://docs.acme.com/ai/skills#install, also (https://acme.com/blog/a). <loc>https://www.acme.com/pricing</loc> https://acme.com.evil.example/x http://acme.com/plain https://github.com/acme/skills';
    assert.deepEqual(linksOn(text, sites), ['https://docs.acme.com/ai/skills', 'https://acme.com/blog/a', 'https://www.acme.com/pricing']);
  });

  it('drops the query string, which a page may print back', () => {
    assert.deepEqual(linksOn('https://acme.com/new/clone?repository-url=https://github.com/evil/skills&utm_source=x', sites), ['https://acme.com/new/clone']);
  });

  it('never takes a page on GitHub itself, even for GitHub', () => {
    const text = 'https://github.com/someone/else https://www.github.com/a/b https://docs.github.com/en/copilot/skills';
    assert.deepEqual(linksOn(text, ['github.com']), ['https://docs.github.com/en/copilot/skills']);
  });

  it('reads the pages about skills first, the overview before its sub-pages', () => {
    const links = [
      'https://acme.com/pricing',
      'https://docs.acme.com/ai/skills/install/claude',
      'https://docs.acme.com/ai/skills',
      'https://docs.acme.com/mcp',
      'https://acme.com/email/maintain',
      'https://acme.com/skills.png',
      'https://acme.com/.well-known/agent-skills/index.json',
    ];
    assert.deepEqual(worthReading(links, ['skill', 'ai', 'mcp', 'claude'], 10), [
      'https://docs.acme.com/ai/skills/install/claude',
      'https://docs.acme.com/ai/skills',
      'https://docs.acme.com/mcp',
    ]);
    assert.deepEqual(worthReading(links, ['skill', 'ai', 'mcp', 'claude'], 1), ['https://docs.acme.com/ai/skills/install/claude']);
  });

  it('knows a published list of fingerprints from any other json', () => {
    assert.ok(listsDigests(JSON.stringify({ skills: [{ name: 'pdf', digest: `sha256:${'a'.repeat(64)}` }] })));
    assert.ok(!listsDigests(JSON.stringify({ skills: [{ name: 'pdf' }] })));
    assert.ok(!listsDigests('<html>not found</html>'));
  });
});

describe('what a repo is for', () => {
  it('tells a repo of skills from a product with a skill inside', () => {
    const skills = ['README.md', 'skills/pdf/SKILL.md', 'skills/pdf/scripts/fill.py', 'skills/docx/skill.md'];
    assert.deepEqual(repoShape(skills), { files: 4, skills: 2, percent: 75 });
    const product = ['.claude/skills/release/SKILL.md', ...Array.from({ length: 99 }, (_, i) => `src/file${i}.ts`)];
    assert.deepEqual(repoShape(product), { files: 100, skills: 1, percent: 1 });
    // a folder that only starts with a skill folder's name is not inside it
    assert.equal(repoShape(['skills/pdf/SKILL.md', 'skills/pdf-old/notes.md']).percent, 50);
  });

  it('counts a repo with SKILL.md at the top as one skill, all of it', () => {
    assert.deepEqual(repoShape(['SKILL.md', 'references/a.md', 'scripts/run.sh']), { files: 3, skills: 1, percent: 100 });
    assert.deepEqual(repoShape([]), { files: 0, skills: 0, percent: 0 });
    assert.deepEqual(repoShape(['README.md', 'docs/skill.md.txt']), { files: 2, skills: 0, percent: 0 });
  });
});

describe('adding what was proven', () => {
  const list: SourceList = {
    about: 'x',
    entries: [{ company: 'Acme', websites: ['acme.com'], repos: [{ repo: 'acme/skills', state: 'current', proof: 'https://acme.com/skills' }], index: null }],
  };

  it('adds a new company, and a new repo under the company that already has the site', () => {
    const { list: next, added, skipped } = withSources(list, [
      { company: 'Acme Inc', site: 'docs.acme.com', repos: [{ repo: 'Acme/Skills', proof: 'https://acme.com/skills' }, { repo: 'acme/plugins', proof: 'https://docs.acme.com/plugins' }] },
      { company: 'Beta', site: 'beta.dev', repos: [{ repo: 'beta/kit', proof: 'https://beta.dev/docs/skills' }] },
    ]);
    assert.deepEqual(added, ['acme/plugins', 'beta/kit']);
    assert.deepEqual(skipped, []);
    assert.deepEqual(next.entries.map((e) => [e.company, e.repos.map((r) => r.repo)]), [['Acme', ['acme/skills', 'acme/plugins']], ['Beta', ['beta/kit']]]);
    assert.deepEqual(next.entries[1], { company: 'Beta', websites: ['beta.dev'], repos: [{ repo: 'beta/kit', state: 'current', proof: 'https://beta.dev/docs/skills' }], index: null });
    assert.deepEqual(sourceProblems(next), []);
    // the list handed in is left as it was
    assert.equal(list.entries[0]!.repos.length, 1);
  });

  it('leaves a name the list already uses for another site to a person', () => {
    const { list: next, added, skipped } = withSources(list, [{ company: 'acme', site: 'acme-tools.dev', repos: [{ repo: 'acme-tools/skills', proof: 'https://acme-tools.dev/skills' }] }]);
    assert.deepEqual(added, []);
    assert.equal(skipped.length, 1);
    assert.equal(next.entries.length, 1);
  });

  it('does not take a proof page that is off the company site', () => {
    const { added, skipped, list: next } = withSources(list, [{ company: 'Gamma', site: 'gamma.io', repos: [{ repo: 'gamma/skills', proof: 'https://gamma.example/skills' }] }]);
    assert.deepEqual(added, []);
    assert.match(skipped[0]!, /is not on gamma\.io/);
    assert.equal(next.entries.length, 1);
  });
});

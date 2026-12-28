// the checks that stand in for a person's approval: the company's page names the repo, and the
// repo's owner is a GitHub organization verified for the company's site
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { SuffixList } from '../src/core/domain.js';
import { backed, GRACE_DAYS, lookAlikes, namesRepo, orgProof, ownersQuery, siteProof, type RepoOwner } from '../src/skills/proof.js';
import type { Company } from '../src/skills/sources.js';

// the real list has ~10k rules; parse() refuses anything that looks truncated
const psl = SuffixList.parse(['com', 'org', 'dev', 'io', 'co', 'co.uk', 'github.io', ...Array.from({ length: 1000 }, (_, i) => `filler${i}`)].join('\n'));

describe('site proof', () => {
  it('finds the repo as a link or as an install command', () => {
    assert.ok(namesRepo('<a href="https://github.com/acme/skills">our skills</a>', 'acme/skills'));
    assert.ok(namesRepo('git clone https://github.com/acme/skills.git', 'acme/skills'));
    assert.ok(namesRepo('<a href="https://github.com/Acme/Skills/tree/main/pdf">pdf</a>', 'acme/skills'));
    assert.ok(namesRepo('<code>npx skills add acme/skills</code>', 'acme/skills'));
    assert.ok(namesRepo('See github.com/acme/skills.', 'acme/skills'));
    // next.js and friends keep the page's links in embedded json
    assert.ok(namesRepo('{"href":"https:\\/\\/github.com\\/acme\\/skills"}', 'acme/skills'));
  });

  it('does not take a longer name for the repo', () => {
    assert.ok(!namesRepo('https://github.com/acme/skills-pro', 'acme/skills'));
    assert.ok(!namesRepo('https://github.com/acme/skills.js', 'acme/skills'));
    assert.ok(!namesRepo('https://github.com/not-acme/skills', 'acme/skills'));
    assert.ok(!namesRepo('https://skills.example/acme/skills', 'acme/skills'));
    assert.ok(!namesRepo('npm i @acme/skills', 'acme/skills'));
    assert.ok(!namesRepo('nothing here', 'acme/skills'));
    // a dot in a repo name is a dot, not "any character"
    assert.ok(!namesRepo('https://github.com/acme/skillsXmd', 'acme/skills.md'));
  });

  it('keeps the last answer for a week when the page cannot be read', () => {
    assert.deepEqual(siteProof(true, 'docs.acme.com', undefined, '2026-12-28'), { site: 'docs.acme.com' });
    assert.deepEqual(siteProof(false, 'docs.acme.com', { site: 'docs.acme.com' }, '2026-12-28'), {});

    const first = siteProof(undefined, 'docs.acme.com', { site: 'docs.acme.com' }, '2026-12-28');
    assert.deepEqual(first, { site: 'docs.acme.com', unread: '2026-12-28' });
    // the clock starts on the first bad night, not the latest one
    const later = siteProof(undefined, 'docs.acme.com', first, '2027-01-04');
    assert.deepEqual(later, { site: 'docs.acme.com', unread: '2026-12-28' });
    assert.equal(GRACE_DAYS, 7);
    assert.deepEqual(siteProof(undefined, 'docs.acme.com', later, '2027-01-05'), {});

    // never read, so there is no earlier answer to fall back on
    assert.deepEqual(siteProof(undefined, 'docs.acme.com', undefined, '2026-12-28'), {});
    assert.deepEqual(siteProof(undefined, 'docs.acme.com', { org: 'acme.com' }, '2026-12-28'), {});
    // and the page reading fine again clears it
    assert.deepEqual(siteProof(true, 'docs.acme.com', first, '2026-12-29'), { site: 'docs.acme.com' });
  });
});

describe('org proof', () => {
  const org = (websiteUrl: string | null, more: Partial<RepoOwner['owner']> = {}, nameWithOwner = 'acme/skills'): RepoOwner => ({ nameWithOwner, owner: { __typename: 'Organization', isVerified: true, websiteUrl, ...more } });
  const check = (found: RepoOwner | null, sites = ['acme.com']) => orgProof('acme/skills', found, sites, psl);
  const why = (found: RepoOwner | null, sites?: string[]) => (check(found, sites) as { why: string }).why;

  it("passes when the verified organization's website is the company's", () => {
    assert.deepEqual(check(org('https://acme.com')), { org: 'acme.com' });
    assert.deepEqual(check(org('https://opensource.acme.com/projects')), { org: 'opensource.acme.com' });
    // typed by hand on a profile page
    assert.deepEqual(check(org('WWW.Acme.com')), { org: 'www.acme.com' });
    assert.deepEqual(check(org('http://acme.com/')), { org: 'acme.com' });
    // the organization holds the domain the listed site sits under
    assert.deepEqual(check(org('https://acme.com/cloud'), ['cloud.acme.com']), { org: 'acme.com' });
    assert.deepEqual(check(org('https://acme.com'), ['other.dev', 'acme.com']), { org: 'acme.com' });
    // github finds repos whatever the capitals
    assert.deepEqual(check(org('https://acme.com', {}, 'Acme/Skills')), { org: 'acme.com' });
  });

  it('says why when it does not', () => {
    assert.match(why(null), /not found/);
    assert.match(why(org('https://acme.com', {}, 'someone-else/skills')), /moved to someone-else\/skills/);
    assert.match(why({ nameWithOwner: 'acme/skills', owner: { __typename: 'User' } }), /personal account/);
    assert.match(why(org('https://acme.com', { isVerified: false })), /not a verified GitHub organization/);
    assert.match(why(org(null)), /no website/);
    assert.match(why(org('not a url at all')), /no website/);
    assert.match(why(org('https://acme-skills.dev')), /verified for acme-skills\.dev, which is not one of the company's sites/);
  });

  it('does not count a neighbour or a shared ending as the same site', () => {
    assert.match(why(org('https://b.host.com'), ['a.host.com']), /not one of the company's sites/);
    // ends in the same letters, but another domain
    assert.match(why(org('https://notacme.com')), /not one of the company's sites/);
    // two steps up is someone else's business
    assert.match(why(org('https://acme.com'), ['a.b.acme.com']), /not one of the company's sites/);
    // nobody owns github.io or co.uk, even if a profile says so
    assert.match(why(org('https://github.io'), ['acme.github.io']), /no website of its own/);
    assert.match(why(org('https://co.uk'), ['acme.co.uk']), /no website of its own/);
  });

  it('asks about every repo in one request', () => {
    const q = ownersQuery(['acme/skills', 'beta-co/agent.skills']);
    assert.match(q, /^\{ r0: repository\(owner: "acme", name: "skills"\) \{ nameWithOwner owner \{/);
    assert.match(q, /r1: repository\(owner: "beta-co", name: "agent\.skills"\)/);
    assert.match(q, /\.\.\. on Organization \{ isVerified websiteUrl \}/);
  });

  it('needs a machine check, not only a signature', () => {
    assert.ok(backed({ site: 'acme.com' }));
    assert.ok(backed({ org: 'acme.com' }));
    assert.ok(!backed({ approved: true }));
    assert.ok(!backed({}));
  });
});

describe('look-alike entries', () => {
  const co = (company: string, ...websites: string[]): Company => ({ company, websites, repos: [], index: null });
  const clash = (...entries: Company[]) => lookAlikes(entries, psl).map((c) => `${c.company}: ${c.site} ~ ${c.like.site}`);

  it('holds an entry whose site could be taken for an earlier one', () => {
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'acmecorp.dev')), ['Fake: acmecorp.dev ~ acmecorp.com']); // another ending
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'acmec0rp.com')), ['Fake: acmec0rp.com ~ acmecorp.com']); // look-alike letter
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'acmecrop.com')), ['Fake: acmecrop.com ~ acmecorp.com']); // one typo
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'get-acmecorp.com')), ['Fake: get-acmecorp.com ~ acmecorp.com']); // decoy word
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'docs.acmecorp.com')), ['Fake: acmecorp.com ~ acmecorp.com']); // the same site
    // the part someone owns is what's compared: acmecorp.co.uk is acmecorp
    assert.deepEqual(clash(co('Acme', 'acmecorp.com'), co('Fake', 'www.acmecorp.co.uk')), ['Fake: acmecorp.co.uk ~ acmecorp.com']);
  });

  it('leaves everyone else alone', () => {
    assert.deepEqual(clash(co('Acme', 'acmecorp.com', 'acmecorp.dev'), co('Beta', 'betaworks.io')), []); // a company's own sites
    assert.deepEqual(clash(co('Box', 'box.com'), co('Fox', 'fox.com')), []); // short names differ by a letter all the time
    assert.deepEqual(clash(co('A', 'alpha.github.io'), co('B', 'bravo.github.io')), []); // shared hosting isn't a shared name
  });

  it('holds nothing on the real list', () => {
    const { entries } = JSON.parse(readFileSync('data/skills/verified-sources.json', 'utf8')) as { entries: Company[] };
    assert.deepEqual(clash(...entries), []);
    // the case that came up for real: the wordpress.org project next to automattic's wordpress.com
    assert.deepEqual(clash(...entries, co('WordPress', 'wordpress.org')), ['WordPress: wordpress.org ~ wordpress.com']);
  });
});

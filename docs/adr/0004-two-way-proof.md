# ADR-0004: Two-way proof instead of hand approval

Status: accepted (2026-12-28)

## Context

A skill has no registry, so the official skills come from a list: `data/skills/verified-sources.json` names a company, its websites, and the repos its skills live in. Until now each repo needed a proof page on the company's site, and a person had to open that page and write their name next to the entry before it counted in full.

That works for 27 repos. It doesn't work for 1,000, and it goes stale without anyone noticing: a page can drop its link the day after it was approved.

A person is also the wrong tool for the job. Whether a page links to a repo, and whether a GitHub organization has proven it controls a domain, are both facts a machine can read.

## Decision

An entry on the list is a claim. The nightly index build checks every claim against two things the author of the claim doesn't control.

| Proof | Question | Where the answer comes from |
|---|---|---|
| site | Does the company's own website name this repo? | the proof page is fetched and searched for the repo |
| org | Is the repo owned by a GitHub organization that has proven it controls the company's domain? | GitHub's Verified badge, and the website on the organization's profile |

GitHub only shows the Verified badge after the organization proves control of a domain through DNS, and the profile website has to be on that domain. So the org proof can't be had by opening an account with a similar name.

What the two proofs add up to:

| Proofs | Result |
|---|---|
| site and org | official, no person needed |
| one of them | official, shown as one-way proof |
| one of them, and a maintainer approved it | official |
| none | left out of the index, and reported by the build |

The site proof alone is the weaker one: a forum or a blog comment on a company's domain can link anywhere. The org proof alone says the repo is the company's, but not that the company points people to it. Each covers the other's gap, which is why both are needed before the person is dropped.

Fingerprints a company publishes on its own site under `/.well-known/agent-skills/` need no second proof. The site is saying it directly, and a redirect off the site is refused.

Rules that go with it:

1. The list holds claims and nothing else. `review` and `last_checked` are gone. What was proven, and when it stopped being true, lives in the index, which is rebuilt every night.
2. A proof that stops holding is dropped the same night. The one exception is a page that couldn't be read at all (site down, request refused): the last answer is kept for 7 days, so one bad night doesn't drop a company.
3. The org website has to be one of the company's listed sites, below one, or directly above one (`amazon.com` for `aws.amazon.com`). A sibling doesn't count.
4. The repo has to still be where the list says. A repo that was moved to another owner fails the org proof, even though GitHub redirects the old address.
5. Results name the domain that was proven, not only the company name. The name is the one part of an entry no machine checks.
6. An entry whose website looks like one listed earlier for another company (same name under another ending, a look-alike letter, one typo, a decoy word around the name) is held back until a maintainer approves it.
7. `approved_by` stays, as the override for a real exception: a company that never verified its GitHub organization, or a name clash that turns out to be fine.
8. The GitHub lookups happen in the nightly build, which has its own token. Nothing changes for the person running a check: still no GitHub API calls.
9. A proof page can't be on github.com itself, even for a company whose website that is: anyone can write a page there. It can't have a query string either, because a page that prints its own address back would name any repo.

## What this changes

- Adding a company is a pull request with a name, a website, a repo and a proof page. CI checks the claim on the pull request, so a reviewer doesn't have to.
- On today's list: 18 of 25 owners are verified organizations on the company's domain, and 24 of 27 proof pages name the repo when fetched. Most of the list is confirmed both ways without anyone signing off.
- A company that removes the link from its site loses the site proof the next night.

## Limits

- The org proof needs a GitHub organization. A company that publishes from a personal account can only get one-way proof, or a maintainer's approval.
- A proof page that builds its content in the browser may not contain the repo when fetched. The entry then has one-way proof until the proof link points at a page that does.
- The look-alike rule compares entries with each other. It can't know about a company that isn't on the list yet, so the first entry for a name still gets a reviewer's eyes on the pull request.

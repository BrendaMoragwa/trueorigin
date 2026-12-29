# ADR-0005: Three kinds of source, and a list of reported skills

Status: accepted (2026-12-28)

## Context

ADR-0004 made the list of official skills check itself: a company's repo counts when the company's site names it and a verified GitHub organization owns it. That list has 25 companies. Most skills people install are not from those companies. They come from a plugin directory, from a well-known person's repo, or from a repo someone found on GitHub. For all of those the answer was CAN'T CONFIRM with nothing else to say, and an answer that is almost always "don't know" teaches people to click through it.

Two things were known about those skills and not used. A public plugin directory points at the repo a plugin lives in. GitHub knows a repo's topics, stars and age. Neither is proof of identity the way ADR-0004's checks are, so neither can be folded into the same tier.

Separately, when a skill is found to be malicious and published as a sample, the same files turn up again under new names. Nothing matched them.

## Decision

The index carries three kinds of source. Every source says which it is, and the verdict wording follows the kind.

| Kind | How a repo gets in | What the result says | Answer |
|---|---|---|---|
| company | on the list, with the two-way proof of ADR-0004 | official, from the company | OFFICIAL |
| directory | a plugin directory named in the list points at it | the publisher's skill, as listed in that directory, one-way proof | OFFICIAL |
| community | found by GitHub topics the list names, above a floor on stars, not a fork | named, with its stars and age; nobody vouches for it | CAN'T CONFIRM |

Rules that go with it:

1. A directory listing is treated like the `site` proof of ADR-0004: one party, not the publisher, says the repo is theirs. So it gives LIKELY_OFFICIAL, never VERIFIED_OFFICIAL, and the result names the directory.
2. Only a company on the list is taken at its word about what it ships. For a directory or community skill, hidden or harmful contents still block, as they do for a skill from nowhere.
3. A community repo's stars and age are facts about the repo, not about who runs it. Stars can be bought, so a community skill is never called official, however many it has. What the numbers buy is a better answer: the repo is named, the user sees how established it is, and a changed copy of a skill from a repo with 1,000 stars or more that turns up somewhere else is SUSPICIOUS, with the home repo as the official source. Below that, a changed copy is a warning: it is as likely a fork.
4. Shared names and author claims only count against company sources. Community repos are full of skills called `commit` and `pdf`, and a GitHub login is not a brand.
5. When two sources published the same files, the better-backed kind is the home of the skill. Between two community repos, the one that published first.
6. The list names the directories and the topic rule (`directories`, `community` in `verified-sources.json`). The build reads them; nothing about where to look is written into the script.
7. A directory or community repo that can't be read one night is left out that night. A company repo that can't be read still fails the build, as before.
8. The index has a size limit, because a check opens all of it: the build publishes at most 24 MiB and a checker downloads at most 32 MiB (`src/skills/budget.ts`). Company and directory repos always go in. If those alone are over the limit the build fails and yesterday's index stays up. Community repos share `max_mib` of the index between them (4, set in the list), most starred first, and the ones that don't fit are left out.
9. A repo a directory lists is a directory repo, even when the topic search finds it too.
10. A listed repo's address vouches for its default branch and nothing else. GitHub serves pull requests (`refs/pull/7/head`) and the commits of forks, by an id of any length, under the parent repo's address, and a ref doesn't say whether it is a branch, a tag, a commit or one of those. So a skill asked for by ref is the publisher's only when its files match a version the index has from the repo's history. A plugin marketplace asked for by ref is never confirmed, because what its plugins run has no fingerprint to match.

The index also carries a list of reported skills (`data/skills/known-bad.json`): for each sample from a public dataset of malicious skills, its folder digest and the hash of each of its own files. "Own" means not shared with any benign skill in the same dataset, because a poisoned sample keeps most of the files of the skill it was built from, and the build also drops any hash a skill on the index has. A skill that matches by folder or by one file is BLOCKED, from any source, and the answer names the sample and the set. The samples themselves are never copied into the repo. Only hashes are kept, with the dataset's address and commit.

## What this changes

- On 2026-12-28 the index grows from 48 repos to about 460: 48 company, 219 from Anthropic's plugin directory, 200 community repos with the most stars under three topics.
- A skill from one of the 219 directory repos is OFFICIAL with one-way proof instead of CAN'T CONFIRM.
- A skill from one of the 200 community repos is still CAN'T CONFIRM, but the answer names the repo, its age and its stars, and a changed copy of one of its skills elsewhere is caught.
- On 2026-12-29 the first full build came to 45 MB, with two thirds of it community repos and 12 MB of that one collection of 18,000 skills. No checker downloads that much, and opening it took over a second. Rule 8 came out of that: with a 4 MiB share, about 30 of the 200 community repos go in, the most starred ones, and the index is 18 MiB.
- 220 reported samples from MalSkillBench's wild and test sets are blocked by fingerprint whatever they are renamed to. A weekly job checks that every one still matches and no benign skill does.

## Limits

- A directory is trusted to point at the right repo. If a listing goes stale and the repo it points at changes hands, the new owner's skills are LIKELY_OFFICIAL until the listing is fixed. That is the same exposure a company's docs page has under ADR-0004.
- Community discovery is a search by topic. A repo without the topics isn't found, and a repo with the topics and bought stars is listed, which buys it nothing beyond being named.
- The known-bad list knows what was reported. A sample changed in one byte of every file matches nothing, and the content rules take over. The list is a floor, not a scanner.
- Most community repos found are left out for size, the big collections among them. A skill from one of those gets the plain CAN'T CONFIRM. If the same skill also lives in a repo on the index, it is matched there.
- The whole index is read on every check. That holds up to a few hundred company repos. Past that the index needs a layout a check can look things up in without reading all of it.
- The nightly build now reads some 460 repos, six at a time, and keeps the partial clones between runs. Downloading was never the slow part: the first builds took an hour because git was asked about each skill folder in turn, and each answer walks the whole history. Since 2026-12-29 a repo's history is read once for all of its folders.

# Architecture

## What it does

Given a package name, repo URL, website or agent skill, answer "is this the official source?" with the evidence behind the answer. It should be fast enough to run before every install.

It doesn't detect malware or known vulnerabilities, and it doesn't try to prove code is safe. Other tools do that (GuardDog, OSV-Scanner). This only answers the identity question.

## Layout

```
src/
  core/       pure logic, no network: parsing, typo candidates, rules (site-rules.ts for websites, skill-rules.ts for skills), domain names, policy, engine.
              confusables.ts is generated from Unicode's confusables.txt by `npm run confusables`, pinned to a version
  adapters/
    package.ts     one PackageAdapter for every package registry
    registries.ts  Registry per registry (npm, pypi, cargo, gem, composer): lookups, manifest parsing
    nuget.ts, maven.ts  the same for NuGet (plus NuGetStats: bulk search) and Maven Central
    stats.ts       StatsSource: downloads + typo neighbours (npm bulk api, or top lists)
    github.ts      GitHubAdapter: identify the repo, then check what its name imitates
    website.ts     SiteAdapter: the project a domain belongs to (--for, or worked out from the name)
    dns.ts         does a domain exist (dns.google), when was it registered (rdap), public suffix list
    skill.ts       SkillAdapter: stream the repo archive, find the skill folders, inspect and match each one
    depsdev.ts, ecosystems.ts, popular.ts, http.ts, cache.ts
  integrations/
    commands.ts    what a shell command would install, clone or run (npm, pip, cargo, git, curl | sh, ...), for the hook and the install wrapper
    manifests.ts   dependency files for `scan` and the hook: package.json, requirements, pyproject, Cargo.toml, .csproj, pom.xml, gradle
    manifest-names.ts  which names count as dependency files (light, so the hook can skip other edits without the parsers)
    edits.ts       what a Write or Edit adds to a dependency file
    lockfiles.ts   npm, yarn, pnpm, bun, Cargo, poetry, uv, Pipfile, NuGet and gradle lockfiles
    toml.ts        just enough toml for those files
    project-scan.ts  the scan itself (collect, check, sort worst first), shared by the cli and mcp
    claude-hook.ts Claude Code PreToolUse hook: shell commands and dependency file edits. deny fakes and skills
                   nobody can review; for the unconfirmed, a note for Claude or the user's permission prompt
    mcp.ts         MCP server over stdio, no sdk
  skills/
    files.ts       tar.gz read as it streams, with size limits; a skill folder on disk
    fingerprint.ts digests of a skill folder, and line sketches for "close to, but changed"
    official.ts    the index of official skills: exact, older, removed, changed, claims
    sources.ts     reads and validates data/skills/verified-sources.json
    proof.ts       the two checks behind an official source: the company's site names the repo, its owner is a verified org
    signature.ts   the pinned public key, and the check that the published index was signed with it
    hidden.ts      code nobody could see when reviewing: compiled, encoded, packed, invisible text
    behavior.ts    what scripts and instructions do: secrets sent out, remote shells, hiding actions from you
    installed.ts   the skills folders on this machine, for `scan --skills`
    frontmatter.ts, names.ts, text.ts
  cli/        `check`, `scan`, the install wrapper (`trueorigin pip install ...`), `hook` and `mcp` entry points
  index.ts    wires adapters into the engine
plugin/      the claude code plugin, built by `npm run build:plugin` (scripts/build-plugin.mjs) and committed,
             because the claude directory installs straight from the repo. readable compiled js, no bundle and no
             source maps, so the directory's scan can read it. `npm version` rebuilds it, a release fails if it's stale,
             and test/plugin.test.ts checks it against the directory's rules
.claude-plugin/marketplace.json  the self-hosted marketplace, pointing at plugin/
data/skills/verified-sources.json  companies whose skills count as official, with a proof page for each repo
scripts/build-skill-index.mjs      checks each claim on that list, then fingerprints every skill in the repos that passed;
                                   run nightly by .github/workflows/skill-index.yml
scripts/sign-skill-index.mjs       signs that index in the same workflow; scripts/new-index-key.mjs makes the key pair
scripts/benchmark-skills.mjs       accuracy of the content rules on public labelled datasets (downloaded, never committed)
scripts/eval-skills.mjs            the official skills, exact copies and one-line edits, end to end
```

Flow: `parseSubject(input)` -> `adapter.collect(subject)` gives `Facts` -> `decide(subject, facts)` gives the verdict. `verifyMany` lets adapters `prefetch` shared data for a batch first.

Sites go the other way: the project's registry page or repo has to name the domain, and the site itself is never fetched. `--for` is verified with the engine first, so a typo in it can't vouch for anything. Without `--for`, `SiteAdapter.guess` tries popular packages named like the domain, then the GitHub account with that name, then GitHub search, then typos of very popular packages. It stops at the first project that lists the site, and otherwise compares against the most popular one it found.

Adapters only collect facts. All the judgement is in `core/rules.ts`, which is pure and has the most tests. Adding a package registry means a `Registry` and a `StatsSource`; the adapter, rules and output stay the same.

## Skills

A skill has no registry, so there's nothing to point at a repo and nothing for the repo to point back at. The identity check is a list instead: `data/skills/verified-sources.json` names companies and the repos their skills live in. Each entry is a claim, and the nightly build checks it two ways (ADR-0004): the proof page on the company's own website names the repo, and the repo's owner is a GitHub organization verified for the company's domain. Both make the repo official with no person involved, one makes it official with one-way proof, none leaves it out. A page that can't be read keeps its last answer for 7 days. An entry whose website looks like an earlier entry's waits for a maintainer. A repo marked `marketplace` also ships other people's plugins, and only the plugins whose manifest names the company count as theirs.

`scripts/build-skill-index.mjs` turns that into `skills-index.json`: a digest of every skill folder, for every version in the repo's history, plus line sketches for spotting edited copies. A GitHub Action rebuilds it every night, signs it (`skills-index.signed`: the Ed25519 signature on the first line, then the JSON as it was signed) and pushes it to the `skill-index` branch, so main is never written to and a newly listed company needs no release. The GitHub lookups for the org proof happen here, in one batched request with the job's own token, never on the machine running a check. If a repo can't be read the build fails and yesterday's index stays up.

A check goes like this:

1. Download the repo from `codeload.github.com` as one tar.gz, at a ref or HEAD. There are no GitHub API calls, so no rate limit.
2. Read the archive as it streams in. Every SKILL.md is kept; other files are kept up to 200 MB in total. When that runs out on a big monorepo, a second download at the same commit keeps only the folders being checked. Compressed size is capped at 512 MB and unpacked size at 4 GB. A download that stalls for 30 seconds or runs past 5 minutes is stopped with a clear error.
3. Find the skill folders, or the one named with `#name`. There's no limit on how many: every file is handed to its skill in one pass over the tree, so a repo of thousands costs the same pass as a repo of ten.
4. For each folder, match it against the index: same digest as a published version (current, older or removed), close to one but changed, or claiming a company's name in its metadata with nothing to back it.
5. Run the content rules (`hidden.ts`, `behavior.ts`). A folder whose files didn't all fit in memory is skipped here: half a skill proves nothing either way.
6. `decideSkill` in `core/skill-rules.ts` gives each folder a verdict and a `contents`, and the repo the worst of each.

A skill result has two parts, and they're decided apart. The verdict says who made it. `contents` says what reading it found: `clear`, `warnings`, `blocked` or `unread`. They used to be one field, and a skill with hidden code from an unknown author came back as "not official", which claims something about its author that nobody checked.

Who made it:

- From a listed company (downloaded from their repo, or the same files as a version they published): official.
- A changed copy of a listed skill: `IMPERSONATION`, with the official one as `canonical`. For a folder on disk it's `UNKNOWN` with a warning instead: there's no distributor to blame, and the change may be the user's own edit or the company's app syncing a newer version.
- Claims a listed company but matches nothing: `IMPERSONATION` (or `UNKNOWN` on disk).
- Everything else: `UNKNOWN`.

What's inside:

- From a listed company, findings are `warnings` at most, because the question is who it came from, and official is not a promise of safety.
- From anyone else, anything hidden or harmful is `blocked`. A changed copy that also carries a payload is both: `IMPERSONATION` and `blocked`.
- `unread` means it wasn't read: the source is on a host other than GitHub, the repo is too big to download, or the skill's files didn't fit in the 200 MB budget even on the second pass. Nothing is known, and that is never a pass.

`core/policy.ts` turns the pair into what people see and what gets stopped, and every surface uses it: the one-word answer (`answerFor`), the exit code, the install wrapper and the hook. A fake, a blocked skill and an unread skill all stop an install. Only a fake is called not official.

The content rules read bytes and never run anything. Findings carry our own sentence, a file and a line, never the skill's text, because that text may be written to steer the agent reading our output. Rules for scripts skip text that's only printed or quoted, and the instruction rules skip lines marked as what not to do (security skills describe attacks to warn about them). A decode on one line and an exec on another only blocks when they're linked: the exec line uses the decode, or a name assigned from it.

Installs from GitHub get held to the commit that was checked. The install wrapper rewrites `owner/repo` to `owner/repo#<commit>` (or adds `--pin` for `gh skill install`), so a push between the check and the install can't change the files.

## Identity model

```
  npm package  --"my source is R"-->  repo R
       ^                                |
       +------"I am package N"----------+     (+ provenance: "built from R")
```

Who controls each signal:

| signal | controlled by | can an impersonator fake it? |
|---|---|---|
| npm `repository` field | publisher | yes, it can point anywhere |
| repo `package.json` name | repo owner | only in their own repo |
| SLSA provenance | CI identity (OIDC) | only for their own repo |
| downloads / stars | everyone | expensive |

So if package P points at repo R, R says it's package N, and npm N also points at R, then P is borrowing N's identity, and that gives `IMPERSONATION`. Typosquats are usually fully self-consistent (their own repo and name), so the look-alike check runs before any positive verdict.

Popularity alone can get a package to `LIKELY_OFFICIAL`, but never `VERIFIED_OFFICIAL`.

Two things look like borrowing an identity and aren't:

- **Monorepo siblings.** `regex-syntax` declares the `regex` repo, whose root Cargo.toml names `regex`, and crates.io agrees the repo is regex's. Every candidate manifest path is read (`regex-syntax/Cargo.toml` names it), and when none names the package, the owners of both packages are compared: shared owners is a sibling, different owners is `IMPERSONATION`. Owner lists come with the npm, PyPI and NuGet responses; crates.io costs one request, only in this case.
- **Renamed repos.** dulwich declares `dulwich/dulwich` and signs builds from `jelmer/dulwich`; GitHub redirects one to the other. When the signed build names another repo, both names are resolved through the GitHub API before calling it a conflict. If that lookup fails the answer is `UNKNOWN`, not `SUSPICIOUS`.

Two checks are about time rather than who points at whom:

- **Brand-new packages.** For a name that's days old, a matching repo and even a signed build are cheap to set up, so they don't prove it's the package anyone meant. Under 30 days and under 1,000 weekly downloads caps the answer at `UNKNOWN` (`SUSPICIOUS` if nothing backs it up). The age is only looked up for quiet packages, from data the registry already returns (deps.dev for npm, since npm's full packument is 1.9MB for preact).
- **Repo takeovers.** Registry links and provenance name a repo, not an owner. If the name changes hands they vouch for the new holder, so a repo created more than 30 days after the latest release pointing at it is `SUSPICIOUS`. If that check fails, a positive answer becomes `UNKNOWN`.

## Output

`Verdict`, schema version 1: `input`, `subject` (purl), `verdict`, `strength`, `canonical` (purl of the real thing, if known), `summary`, `evidence[]`, `checkedAt`. Skills from GitHub add `commit`, and a repo of several skills adds `skills[]`: name, verdict, a short reason and the official version if there is one, worst first. Breaking changes bump `schemaVersion`.

`strength` is `strong`, `moderate` or `weak`. It's not a percentage on purpose: the rules assign it, nothing measures it. Real accuracy numbers will come from the dataset.

## Security

Everything fetched comes from people we don't trust, and agents read our output.

- only a fixed set of HTTPS API hosts are contacted, re-checked on every redirect (RDAP servers are added from IANA's bootstrap file)
- websites being checked are never fetched
- 10s timeout, 8MB response cap. Skill archives are the one stream: 512MB compressed, 4GB unpacked, 30s idle, 5 minutes in all
- skill files are read in memory and never written to disk, run, or quoted in the output
- the GitHub token is only sent to api.github.com
- nothing fetched is ever executed
- control, ANSI and bidi characters are stripped from untrusted strings before printing
- no AI in the decision path (see ADR-0001)
- no runtime dependencies (see ADR-0002)

## Performance

- lookups for a check run in parallel
- npm typo detection checks 100-250 candidates in one or two bulk requests. PyPI/crates.io compare locally against a cached top list (about 0.8MB for PyPI), so they cost nothing after the first check.
- data sources are picked cheapest first: registries and deps.dev, then ecosyste.ms (5000 req/h, no key), then GitHub's API (60 req/h without a token) only when needed
- ecosyste.ms's reverse lookup (packages claiming a repo) is deliberately not used: squatters claim real repos too, so it's a phone book, not proof
- concurrent identical requests are deduped, plus a disk cache (6h for hits, 30min for 404s) that prunes itself
- batches: `verifyMany` fetches downloads for a whole dependency list in one bulk call. A package with 10M+ weekly downloads skips the typo lookup, since nothing on npm is 100x bigger.
- repo checks use GitHub's "primary language" to decide which registries to ask: a JavaScript repo never hits PyPI, Packagist and friends. Unknown language means all of them.
- the imitation checks for a repo run cheapest and strongest first and stop at the first hit; GitHub search (10 req/min) is last
- in practice: 25 real dependencies take about 2.3s cold, 1.4s cached

- a skill repo is one archive download, however many skills it has. A repo of several hundred MB takes 10 to 30 seconds, mostly GitHub's transfer time
- matching a skill against the official ones is a lookup, not a comparison with each in turn: the index is turned around once, into which official skills have a given file or a given sampled line. The biggest repo we test with (12,703 skills, 224 MB compressed) takes about 100 seconds: two downloads of about 30 seconds, then about 40 seconds to read the 8,515 skills that fit in memory. Before the lookup that last part took over two minutes
- the hook has 60 seconds before Claude Code stops it, so it answers at 50 with what it has. An unfinished skill check is denied rather than let through

## Testing

`npm test` covers the pure rules, the parsers, the http hardening, the cache, output formatting, the install guard, site checks, and end-to-end engine runs against a fake network, including request budgets (how many calls a check is allowed to make). For skills, `scripts/eval-skills.mjs` runs every official skill plus exact copies and one-line edits of them, and `scripts/benchmark-skills.mjs` scores the content rules on two public datasets (numbers in the README). The plan is to do the same for packages with a public dataset of real and known-fake ones.

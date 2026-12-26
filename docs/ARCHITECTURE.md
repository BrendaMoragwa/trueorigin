# Architecture

## What it does

Given a package name or repo URL, answer "is this the official source?" with the evidence behind the answer. It should be fast enough to run before every install.

It doesn't detect malware or known vulnerabilities, and it doesn't try to prove code is safe. Other tools do that (GuardDog, OSV-Scanner). This only answers the identity question.

## Layout

```
src/
  core/       pure logic, no network: parsing, typo candidates, rules (site-rules.ts for websites), domain names, policy, engine.
              confusables.ts is generated from Unicode's confusables.txt by `npm run confusables`, pinned to a version
  adapters/
    package.ts     one PackageAdapter for every package registry
    registries.ts  Registry per registry (npm, pypi, cargo, gem, composer): lookups, manifest parsing
    nuget.ts, maven.ts  the same for NuGet (plus NuGetStats: bulk search) and Maven Central
    stats.ts       StatsSource: downloads + typo neighbours (npm bulk api, or top lists)
    github.ts      GitHubAdapter: identify the repo, then check what its name imitates
    website.ts     SiteAdapter: the project a domain belongs to (--for, or worked out from the name)
    dns.ts         does a domain exist (dns.google), when was it registered (rdap), public suffix list
    depsdev.ts, ecosystems.ts, popular.ts, http.ts, cache.ts
  integrations/
    commands.ts    what a shell command would install, clone or run (npm, pip, cargo, git, curl | sh, ...), for the hook and the install wrapper
    manifests.ts   dependency files for `scan` and the hook: package.json, requirements, pyproject, Cargo.toml, .csproj, pom.xml, gradle
    manifest-names.ts  which names count as dependency files (light, so the hook can skip other edits without the parsers)
    edits.ts       what a Write or Edit adds to a dependency file
    lockfiles.ts   npm, yarn, pnpm, bun, Cargo, poetry, uv, Pipfile, NuGet and gradle lockfiles
    toml.ts        just enough toml for those files
    project-scan.ts  the scan itself (collect, check, sort worst first), shared by the cli and mcp
    claude-hook.ts Claude Code PreToolUse hook: shell commands and dependency file edits. deny fakes; for the
                   unconfirmed, a note for Claude, or the user's permission prompt in strict mode
    mcp.ts         MCP server over stdio, no sdk
  cli/        `check`, `scan`, the install wrapper (`trueorigin pip install ...`), `hook` and `mcp` entry points
  index.ts    wires adapters into the engine
plugin/      the claude code plugin, built by `npm run build:plugin` (scripts/build-plugin.mjs) and committed,
             because the claude directory installs straight from the repo. readable compiled js, no bundle and no
             source maps, so the directory's scan can read it. `npm version` rebuilds it, a release fails if it's stale,
             and test/plugin.test.ts checks it against the directory's rules
.claude-plugin/marketplace.json  the self-hosted marketplace, pointing at plugin/
```

Flow: `parseSubject(input)` -> `adapter.collect(subject)` gives `Facts` -> `decide(subject, facts)` gives the verdict. `verifyMany` lets adapters `prefetch` shared data for a batch first.

Sites go the other way: the project's registry page or repo has to name the domain, and the site itself is never fetched. `--for` is verified with the engine first, so a typo in it can't vouch for anything. Without `--for`, `SiteAdapter.guess` tries popular packages named like the domain, then the GitHub account with that name, then GitHub search, then typos of very popular packages. It stops at the first project that lists the site, and otherwise compares against the most popular one it found.

Adapters only collect facts. All the judgement is in `core/rules.ts`, which is pure and has the most tests. Adding a package registry means a `Registry` and a `StatsSource`; the adapter, rules and output stay the same.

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

`Verdict`, schema version 1: `input`, `subject` (purl), `verdict`, `strength`, `canonical` (purl of the real thing, if known), `summary`, `evidence[]`, `checkedAt`. Breaking changes bump `schemaVersion`.

`strength` is `strong`, `moderate` or `weak`. It's not a percentage on purpose: the rules assign it, nothing measures it. Real accuracy numbers will come from the dataset.

## Security

Everything fetched comes from people we don't trust, and agents read our output.

- only a fixed set of HTTPS API hosts are contacted, re-checked on every redirect (RDAP servers are added from IANA's bootstrap file)
- websites being checked are never fetched
- 10s timeout, 8MB response cap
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

## Testing

`npm test` covers the pure rules, the parsers, the http hardening, the cache, output formatting, the install guard, site checks, and end-to-end engine runs against a fake network, including request budgets (how many calls a check is allowed to make). The plan is to add a public dataset of real and known-fake packages and publish the numbers.

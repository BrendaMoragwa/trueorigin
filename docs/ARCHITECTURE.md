# Architecture

## What it does

Given a package name, repo URL, website or agent skill, answer "is this the official source?" with the evidence behind the answer. It should be fast enough to run before every install.

It doesn't detect malware or known vulnerabilities, and it doesn't try to prove code is safe. Other tools do that (GuardDog, OSV-Scanner). This only answers the identity question.

## Layout

```
src/
  core/       pure logic, no network: parsing, typo candidates, rules, domain names, policy, engine.
              rules.ts only dispatches: package-rules.ts and repo-rules.ts are ordered tables (rule-table.ts is the shape),
              site-rules.ts and skill-rules.ts do websites and skills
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
    commands.ts    what a shell command would install, clone or run (npm, pip, cargo, git, curl | sh, claude mcp add, ...), for the hook and the install wrapper
    manifests.ts   dependency files for `scan` and the hook: package.json, requirements, pyproject, Cargo.toml, .csproj, pom.xml, gradle, mcp configs
    mcp-config.ts  the servers an .mcp.json (or vs code / claude desktop config) lists, as the package each runs or the site it's served from
    manifest-names.ts  which names count as dependency files (light, so the hook can skip other edits without the parsers)
    edits.ts       what a Write or Edit adds to a dependency file
    lockfiles.ts   npm, yarn, pnpm, bun, Cargo, poetry, uv, Pipfile, NuGet and gradle lockfiles
    toml.ts        just enough toml for those files
    project-scan.ts  the scan itself (collect, check, sort worst first), shared by the cli and mcp
    claude-hook.ts Claude Code hook: shell commands, dependency file edits, and skills being used. deny fakes
                   and skills nobody can review; for the unconfirmed, a note for Claude or the user's permission prompt
    skill-load.ts  what happens when an installed skill is used: unchanged, changed (and how), or never seen
    skill-source.ts  whether a changed skill's files are in the repo it came from, or in the repo the list ties it to
    record-guard.ts  refuses a command or edit that touches the record of checked skills, after working out ~, variables, cd and wildcards
    mcp.ts         MCP server over stdio, no sdk
  skills/
    files.ts       tar.gz read as it streams, with size limits; a skill folder on disk
    fingerprint.ts digests of a skill folder, and line sketches for "close to, but changed"
    official.ts    the index of official skills: exact, older, removed, changed, claims
    sources.ts     reads and validates data/skills/verified-sources.json
    proof.ts       the two checks behind an official source: the company's site names the repo, its owner is a verified org
    leads.ts       finding companies to add: the repos a lead page mentions, which of a site's pages to read, what gets added
    signature.ts   the pinned public key, and the check that the published index was signed with it
    budget.ts      how big the index may get, and which community repos are left out when it's full
    history.ts     a repo's git history read in one pass: which commits changed which skill folder, and git's tree objects
    hidden.ts      code nobody could see when reviewing: compiled, encoded, packed, invisible text
    behavior.ts    what scripts and instructions do: secrets sent out, remote shells, hiding actions from you
    installed.ts   the skills folders on this machine, for `scan --skills` and to find the folder behind a skill's name
    seals.ts       fingerprints of skills that passed the install check, kept on this machine for the load check, in a file
                   signed with a key kept in another folder; a file that doesn't match, or is gone while the key stays, is
                   dropped and every skill with no record is asked about again
    reach.ts       what a skill can get to: scripts, the libraries they load, addresses, installs, network, logins
    changes.ts     an update described by the files it touched and the reach it added
    frontmatter.ts, names.ts, text.ts
  cli/        `check`, `scan`, the install wrapper (`trueorigin pip install ...`), `hook` and `mcp` entry points
  index.ts    wires adapters into the engine
  plugin.ts   what the claude code plugin runs: `hook` and `mcp` only. it takes no github
              token and ignores GITHUB_TOKEN. the plugin build starts from this file, so the install wrapper isn't in it
plugin/      the claude code plugin: manifest, hooks and readme are in git; dist/, package.json, LICENSE and NOTICE are
             built by `npm run build:plugin` (scripts/build-plugin.mjs) and ignored. The release workflow builds the folder
             and, once a maintainer approves the job (the `plugin` environment), pushes it as the whole tree of the
             `plugin` branch, which the marketplace installs from. readable compiled
             js, no bundle and no source maps, so the directory's scan can read it. test/plugin.test.ts checks it against
             the directory's rules
.claude-plugin/marketplace.json  the self-hosted marketplace, pointing at the `plugin` branch
data/skills/verified-sources.json  companies whose skills count as official, with a proof page for each repo
scripts/build-skill-index.mjs      checks each claim on that list, then fingerprints every skill in the repos that passed;
                                   run nightly by .github/workflows/skill-index.yml
scripts/sign-skill-index.mjs       signs that index in the same workflow; scripts/new-index-key.mjs makes the key pair
data/skills/leads.json             pages that mention skill repos, and where on a company's site to look for its proof page
scripts/find-skill-sources.mjs     runs the two proofs on every repo those pages mention and offers the ones that pass;
                                   run weekly by .github/workflows/skill-sources.yml, which only reports
scripts/benchmark-skills.mjs       accuracy of the content rules on public labelled datasets (downloaded, never committed)
scripts/eval-skills.mjs            the official skills, exact copies and one-line edits, end to end
scripts/eval-updates.mjs           the changed-skill rule: real updates from git history, and poisoned updates from a dataset
```

Flow: `parseSubject(input)` -> `adapter.collect(subject)` gives `Facts` -> `decide(subject, facts)` gives the verdict. `verifyMany` lets adapters `prefetch` shared data for a batch first.

Sites go the other way: the project's registry page or repo has to name the domain, and the site itself is never fetched. `--for` is verified with the engine first, so a typo in it can't vouch for anything. Without `--for`, `SiteAdapter.guess` tries popular packages named like the domain, then the GitHub account with that name, then GitHub search, then typos of very popular packages. It stops at the first project that lists the site, and otherwise compares against the most popular one it found.

Adapters only collect facts. All the judgement is in `core/`, pure and with the most tests: `package-rules.ts` and `repo-rules.ts` are ordered tables where the first rule that holds decides, and each rule has a name a test can point at. The facts a table needs more than once are worked out once, in a view, before the rules run. Adding a package registry means a `Registry` and a `StatsSource`; the adapter, rules and output stay the same.

## Skills

A skill has no registry, so there's nothing to point at a repo and nothing for the repo to point back at. The identity check is a list instead: `data/skills/verified-sources.json` names companies and the repos their skills live in. Each entry is a claim, and the nightly build checks it two ways (ADR-0004): the proof page on the company's own website names the repo, and the repo's owner is a GitHub organization verified for the company's domain. Both make the repo official with no person involved, one makes it official with one-way proof, none leaves it out. A page that can't be read keeps its last answer for 7 days. An entry whose website looks like an earlier entry's waits for a maintainer. A repo marked `marketplace` also ships other people's plugins, and only the plugins whose manifest names the company count as theirs.

The list grows the same way it is checked. `scripts/find-skill-sources.mjs` reads the pages named in `data/skills/leads.json` (a directory's listing of publishers, a curated readme) for every repo they mention. For each owner it asks GitHub one question, whether the account is an organization verified for a website, and then looks on that website for a page that names the repo: first the pages the repo's own readme links to, then the pages the site lists in its `llms.txt` and site map whose address has a word like "skills" or "agent". A page on github.com itself is never taken, since anyone can write one, and neither is an address with a query string or with the repo's name in it, since a page that prints its own address back would name any repo. A repo is offered when both hold, it has a `SKILL.md` in it, and it still lives at that address. `--write` adds those to the list, under the company that already has the site or as a new one. Being on a lead page counts for nothing by itself, so a fake that gets itself listed in a directory gains nothing. The list takes the same two rules about proof pages, so a hand-written entry can't get around them. Plenty of companies never verified their GitHub organization. For those the page still has to name the repo, and something other than the account has to say the site is the company's: the list already names it, or trueorigin's own site check finds an established package named like the site whose source repo belongs to the same account (a link a stranger gets onto a company's site fails here, since the stranger's account has no such package), or a maintainer names the site with `--site`. The index shows these with one-way proof. What is left for a person is in the report: an owner that isn't verified and whose site nothing else vouches for (a page on the site it claims proves nothing, since the claim is its own), a verified owner whose site doesn't name the repo, a site that looks like one already listed, a site that publishes its own fingerprints under `/.well-known/agent-skills/`, a repo where skills are a sideline (under `min_skill_percent` of its files sit in skill folders: a product's source tree with a skill or two for the people who work on it), and a repo over `max_files` files, since the nightly build reads a listed repo's whole history. A company's name is the one thing no check covers, so the diff still gets read before it is committed.

Two more kinds of source go into the index without a claim (ADR-0005), and every source says which kind it is. The list names plugin directories (`directories`): a json listing in a repo whose entries point at other repos, Anthropic's `marketplace.json` being the one today. The repos it points at are indexed with the listing as one-way proof, so their skills are LIKELY_OFFICIAL and the result names the directory. The list also names GitHub topics and a floor on stars (`community`): the most starred repos under those topics, forks left out, are indexed as community repos with their star count and creation date. Nobody vouches for those, so their skills stay UNKNOWN, but the answer names the repo and its numbers, and a changed copy of a skill from a repo with 1,000 stars or more is SUSPICIOUS when it turns up elsewhere. Shared names and author claims only count against company sources: a login is not a brand. Only a company is taken at its word about what it ships; for the other two kinds, hidden or harmful contents block.

The index also carries the fingerprints of skills reported as malicious. `data/skills/known-bad.json` holds, per sample from a public dataset, the folder digest and the hash of each of the sample's own files, meaning the files it shares with no benign skill in that dataset (`scripts/known-bad.mjs` computes them; the build also drops any hash a skill on the index has). A skill matching by folder or by one file gets a `known-bad` finding, the one finding that blocks from any source, a company included, and that still counts when the rest of the skill couldn't be read.

`scripts/build-skill-index.mjs` turns that into `skills-index.json`: a digest of every skill folder, for every version in the repo's history, plus line sketches for spotting edited copies, and the known-bad lookups. A GitHub Action rebuilds it every night, signs it (`skills-index.v3.signed`: the Ed25519 signature on the first line, then the JSON as it was signed; the number is the index format, see ADR-0006) and pushes it to the `skill-index` branch, so main is never written to and a newly listed company needs no release. The GitHub lookups for the org proof and the topic search happen here, with the job's own token, never on the machine running a check. If a company repo can't be read the build fails and yesterday's index stays up; a directory or community repo that can't be read is left out for the night. The index has a size limit (`skills/budget.ts`), since a check opens all of it: company and directory repos always go in, and community repos share a few MiB of it, most starred first. The partial clones are cached between runs, so a night's build fetches what changed in some 500 repos rather than cloning them. Reading a repo (`scripts/lib/skill-repo.mjs`, `skills/history.ts`) starts git a handful of times however many skills it has: one walk of the history for the whole repo, one question about every folder at every commit that changed it, and the trees read in bulk. Asking git about each folder in turn took an hour for one collection of 18,000 skills. After the build, the same job replays the night's real updates through the change rule (`scripts/eval-updates.mjs history`) and reports against `test/eval/expected.json`.

A check goes like this:

1. Download the repo from `codeload.github.com` as one tar.gz, at a ref or HEAD. There are no GitHub API calls, so no rate limit.
2. Read the archive as it streams in. Every SKILL.md is kept; other files are kept up to 200 MB in total. When that runs out on a big monorepo, a second download at the same commit keeps only the folders being checked. Compressed size is capped at 512 MB and unpacked size at 4 GB. A download that stalls for 30 seconds or runs past 5 minutes is stopped with a clear error.
3. Find the skill folders, or the one named with `#name`. There's no limit on how many: every file is handed to its skill in one pass over the tree, so a repo of thousands costs the same pass as a repo of ten.
4. For each folder, check it against the known-bad fingerprints, then match it against the index: same digest as a published version (current, older or removed) from a source of any kind, close to one but changed, or claiming a company's name in its metadata with nothing to back it. When two sources published the same files, the better-backed kind owns them, and between two community repos the one that published first.
5. Run the content rules (`hidden.ts`, `behavior.ts`). A folder whose files didn't all fit in memory is skipped here: half a skill proves nothing either way.
6. `decideSkill` in `core/skill-rules.ts` gives each folder a verdict and a `contents`, and the repo the worst of each.

A skill result has two parts, and they're decided apart. The verdict says who made it. `contents` says what reading it found: `clear`, `warnings`, `blocked` or `unread`. They used to be one field, and a skill with hidden code from an unknown author came back as "not official", which claims something about its author that nobody checked.

Who made it:

- From a listed company (downloaded from their repo's default branch, or the same files as a version they published): official. Downloaded from their repo at a branch, tag, commit or pull request, with files the index doesn't know: `UNKNOWN`, because GitHub serves pull requests and fork commits under the parent repo's address (ADR-0005, rule 10).
- From a repo a plugin directory points at: `LIKELY_OFFICIAL`, as one-way proof, naming the directory.
- From a community repo, or the same files as one of its skills: `UNKNOWN`, naming the repo with its stars and age.
- A changed copy of a listed skill: `IMPERSONATION`, with the official one as `canonical`. Of a community skill from a repo with 1,000 stars or more: `SUSPICIOUS`, with the home repo as `canonical`; from a smaller repo, `UNKNOWN` with a warning, since that is as likely a fork. For a folder on disk it's `UNKNOWN` with a warning in every case: there's no distributor to blame, and the change may be the user's own edit or the company's app syncing a newer version.
- Claims a listed company but matches nothing: `IMPERSONATION` (or `UNKNOWN` on disk).
- Everything else: `UNKNOWN`.

What's inside:

- From a listed company, findings are `warnings` at most, because the question is who it came from, and official is not a promise of safety. The one exception is a match with a reported skill, which is `blocked` from any source.
- From anyone else, a directory-listed or community repo included, anything hidden or harmful is `blocked`. A changed copy that also carries a payload is both: `IMPERSONATION` and `blocked`.
- `unread` means it wasn't read: the source is on a host other than GitHub, the repo is too big to download, or the skill's files didn't fit in the 200 MB budget even on the second pass. Nothing is known, and that is never a pass.

`core/policy.ts` turns the pair into what people see and what gets stopped, and every surface uses it: the one-word answer (`answerFor`), the exit code, the install wrapper and the hook. A fake, a blocked skill and an unread skill all stop an install. Only a fake is called not official.

The content rules read bytes and never run anything. Findings carry our own sentence, a file and a line, never the skill's text, because that text may be written to steer the agent reading our output. Rules for scripts skip text that's only printed or quoted, and the instruction rules skip lines marked as what not to do (security skills describe attacks to warn about them). A decode on one line and an exec on another only blocks when they're linked: the exec line uses the decode, or a name assigned from it.

The install check is one moment, and a skill stays on disk long after it. So the hook checks again when a skill is used. That happens two ways with two events: the agent calls the `Skill` tool (PreToolUse), or the user types `/name` (UserPromptExpansion, which never reaches the tool). Either event only carries the skill's name, so the folder is found the way `scan --skills` finds it, and every folder the name could mean is checked, with the worst one deciding. The folder goes through the same pipeline as any `skill:./folder` check. What's added is memory (`skills/seals.ts`): the fingerprint of each skill that passed the install check, written by the hook and the install wrapper, and for each folder what it looked like at its last load.

`integrations/skill-load.ts` decides from that. An official skill loads quietly. One whose fingerprint is sealed loads with a fixed caution note for the agent. A skill with no history and nothing wrong inside loads quietly: there are no facts to judge it by, and a warning on every skill would teach people to ignore them. The same files as last time are never treated as a change, so the list of official skills being out of reach doesn't turn into prompts.

A changed skill is where the judgement is. Asking about every change doesn't work: the skills on our list change about 6.5 times a year each, and 72% of those updates are text only. So a change is described by what it adds to the skill's reach (`skills/reach.ts`, `skills/changes.ts`): scripts, the libraries they load, web addresses, install commands, whether a script touches the network, other programs or saved logins, and any new warning from the content rules. The user is asked when the update adds something the skill can use on its own. An address or install that only the instructions mention is told to the agent instead, because acting on it means running a command, and the install check sees that command. The reach is stored as hashes, with the file names and a hash per file, so the next change can be named without keeping anything the skill wrote. After an ask, a PostToolUse event for the same skill is how the hook learns the answer was yes. A typed command has no prompt, so it's stopped once with the reason and typing it again is the answer. `scripts/eval-updates.mjs` measures the rule on real updates (3% of 778 ask) and on poisoned ones (88% of 78 refused or asked).

What a change adds says nothing about one that only rewrites the instructions, so a change is traced as well (`integrations/skill-source.ts`). The folder's record carries the repo its skill was installed from, taken from the seal of the install check. When the files change, the hook runs the ordinary skill check on that repo (at the branch it was installed from, then the default branch) and on the repo the folder's own verdict names as the skill's home, and looks for the folder's fingerprints in the result. A listed publisher's repo has them: the folder is that publisher's newest version, a day ahead of the index at most, and it loads as official, which the record remembers for those files. An unlisted repo has them: the publisher made the change, and it's judged by its reach. No repo has them, or none answered in the time the hook has left: the user is asked, whatever the change adds. At most three repos are asked, one after the other, and only for a folder that changed. A pinned commit is skipped, since it can only hold the files that were installed. The rule can't tell a publisher who poisons their own repo from one who doesn't. The poisoned-update numbers above don't measure it, because that dataset's skills have no repo.

Installs from GitHub get held to the commit that was checked. The install wrapper rewrites `owner/repo` to `owner/repo#<commit>` (or adds `--pin` for `gh skill install`), so a push between the check and the install can't change the files. The cost is that the skills CLI keeps the commit in its lock file as a pin and `skills update` then reports the skill as up to date for good. Running the wrapped install again is how it moves.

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
- **Fresh releases.** A version under 7 days old keeps its verdict and carries a caution (`Decision.caution`). It is a field of its own and not part of the summary: the CLI prints it, and the hook, which hands the summary to the agent, does not. When the version has no verified provenance and one of the project's last three settled versions did (older than the 7 days, stable compared with stable and pre-release with pre-release; deps.dev's version list, only fetched for a fresh unsigned version), the verdict is `UNKNOWN` and names the last signed version. A version deps.dev doesn't list yet, for a package it knows, is taken as minutes old. The adapter records the facts, `releasedAt`, `releaseAgeDays`, `releaseUnindexed` and `publishBreak`; the table decides.
- **GitHub without its API.** A 403 or 429 from the first `/repos` call switches the adapter to codeload (existence), deps.dev (stars, signed builds), raw manifests (which package claims the repo) and npm's download numbers (is the name a popular package's). `RepoFacts.apiUnavailable` makes the first rule in the table answer with what wasn't checked. A denial or a name match whose rename couldn't be followed is `unresolved`: said in the answer, never an impersonation.
- **MCP servers and plugins.** Neither has a registry of its own. A server is the package its command runs or the site it's served from, so it becomes a subject the package and site adapters already handle. A plugin marketplace is `plugin:owner/repo`: a skill subject with `plugins` set, so the skill adapter reads the repo's skills from one archive with no GitHub API call. `skill-rules.ts` then answers with who publishes the repo according to the index (company, directory, community or nobody), unless a skill inside stops it. `commands.ts` reads `claude mcp add`, `claude plugin marketplace add` and `claude plugin install --marketplace`; `mcp-config.ts` reads the config files.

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
- a skill load costs about half a second on top of starting node: finding the folder, opening the index and reading the files. The lookup tables for "close to an official skill" are only built when a skill matches no fingerprint, which keeps the common case (an official skill) short

## Testing

`npm test` covers the pure rules, the parsers, the http hardening, the cache, output formatting, the install guard, site checks, and end-to-end engine runs against a fake network, including request budgets (how many calls a check is allowed to make). For skills, `scripts/eval-skills.mjs` runs every official skill plus exact copies and one-line edits of them, and `scripts/benchmark-skills.mjs` scores the content rules on two public datasets (numbers in the README). The plan is to do the same for packages with a public dataset of real and known-fake ones.

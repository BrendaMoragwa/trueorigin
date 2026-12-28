# Security

## Reporting

Please don't open a public issue for security problems. Use the "Report a vulnerability" button under the Security tab of this repo. I'll reply within a few days, and we can agree on a disclosure timeline (usually up to 90 days).

Things I especially want to hear about:

- anything that makes a fake package, repo or skill come back `VERIFIED_OFFICIAL` or `LIKELY_OFFICIAL`
- a skill that hides code or harmful behavior from the checks (a sample helps, sent privately)
- requests to hosts outside the allowlist, token leaks, or any way to get code executed
- output that can spoof the terminal or inject instructions into an agent

## How it's built

- verdicts are rules, no AI reads untrusted content
- only fixed HTTPS API hosts are contacted, checked again on every redirect, with timeouts and size limits. The exception is RDAP servers for domain ages, and only the ones in IANA's bootstrap file.
- websites being checked are never fetched, so an agent can't point trueorigin at an internal address. IPs, `localhost` and intranet names are refused.
- the GitHub token is only sent to api.github.com
- fetched content is parsed, never executed
- skill archives are read in memory as they stream in, never written to disk, and capped at 512 MB compressed and 4 GB unpacked. Paths inside an archive are only used as names, never as places to write
- a skill's text never reaches the output. Findings are fixed sentences with a file and line, so a skill can't use trueorigin to pass instructions to the agent
- the index of official skills is signed (Ed25519) by the nightly build, and the public key is pinned in the code. An index that was changed after signing, or signed by anyone else, is refused, and a skill check then fails instead of passing. The signing key is held in a GitHub environment that only hands it to runs from `main`. `TRUEORIGIN_SKILL_INDEX` points trueorigin at an index of your own, which is taken as it is
- a repo on the list of official skills is re-checked every night: the company's own website has to name it, and its owner has to be a GitHub organization verified for the company's domain. A website that looks like another entry's is held until a maintainer approves it
- control/ANSI/bidi characters are stripped before printing
- package names read from repos or third-party lists are only used if they're valid names for that registry, so they can't carry instructions or escape codes
- `scan` only reads files named like dependency files, and `-r` includes inside a requirements file have to be `.txt`/`.in` files inside the project. A cloned repo's requirements.txt can't make trueorigin read `~/.ssh/id_rsa` and send its lines to PyPI as package names.
- anything the attacker controls (a repo's primary language, its download count) can only make a check faster, never skip one
- if a check that could have found a copy fails (rate limit, outage), weak signals like stars or a verified org don't count, and the answer is "can't confirm"
- no runtime dependencies

## Known limitations

Things trueorigin doesn't catch yet, so you know what you're relying on:

- **Official isn't safe.** If a real maintainer's account or CI is hijacked, the package is still "official". Use a malware scanner too.
- **Repojacking, partly.** Repo checks flag a repo that's younger than the latest release pointing to it. Package checks don't (it would cost a GitHub API call per package), and a takeover that happens within 30 days of a release isn't caught.
- **Patient slopsquats.** A made-up name registered more than 30 days ago that has picked up 1,000+ weekly downloads is judged like any other package. With nothing tying it to a known project it comes back CAN'T CONFIRM, which the hook lets through with a note unless the policy is set to `ask` or `official-only`.
- **Patient typosquats.** Downloads can be botted, so a typosquat that inflates its downloads *and* survives more than 180 days without being reported could pass. Star counts can be bought too, which is why stars alone never give a strong answer.
- **Scoped npm names** are only compared against popular scopes, so a look-alike of a small scope isn't caught.
- **Older generations.** A bare name published before its numbered successor (`beautifulsoup` before `beautifulsoup4`) is CAN'T CONFIRM with a pointer to the new one, not NOT OFFICIAL. If an abandoned old name like that is ever taken over, it gets a warning rather than a block.
- **Shell parsing is best effort.** The hook reads options in front of the subcommand (`npm -g install`, `git -C dir clone`), run-once tools (`npx`, `npm exec`, `bun x`, `uvx`, `pipx run`), scripts handed to a shell (`bash -lc`, `powershell -Command` and `-EncodedCommand`, `cmd /c`, `iex`), and commands inside `if`/`for`/`{ }` blocks. It can't see what isn't written out in the command: a name in a variable (`npm i $PKG`), a command built at run time (`$(...)`, `eval`, `xargs`), aliases and shell functions, or installs run from inside a script or an npm `scripts` entry. Those pass through untouched rather than being blocked. Dependency files changed from the shell (`echo ... >> requirements.txt`) aren't checked at the edit, only when something installs from them.
- **The hook fails open** by default: if trueorigin can't check a package (offline, rate limited), the command runs, with a note to Claude. Skills are the exception: one that couldn't be checked is denied. With the policy set to `ask` (`TRUEORIGIN_HOOK_POLICY=ask`, or the plugin's setting) you're asked first, the same as for anything it can't confirm, and with `official-only` it's denied.
- **Skill content rules are patterns.** They catch the tricks they were written for: code packed in scrambled text, compiled programs, invisible characters, secrets sent out, remote shells, instructions to hide actions from you. A new trick, or a harmful request written in ordinary words, can get past them. The held-out benchmark in the README shows how much. The origin check doesn't depend on them: a changed copy of an official skill is caught however it was changed.
- **Official skills aren't read for blocking.** A skill from a company on the list stays OFFICIAL even if a rule fires on it; the finding shows as a warning. If that company's repo is compromised, its skills are still official until the fingerprints are rebuilt from the bad commits.
- **Skills on disk get the benefit of the doubt.** A changed copy of an official skill in a local folder is CAN'T CONFIRM with a warning, since apps sync skills and people edit them. Hidden or harmful code still makes it BLOCKED.
- **A skill check can be slowed on purpose.** A huge repo or a slow GitHub can push a check past the hook's 50 second budget. The hook then denies the install instead of letting it through, whatever the policy. The install wrapper has no time limit.
- **The local cache is trusted.** Anyone who can write to your cache folder can change results, but they could also change trueorigin itself.
- **The data sources are trusted:** npm, PyPI, crates.io, NuGet, Maven Central, RubyGems, Packagist, GitHub (the skill index on this repo's `skill-index` branch is not taken on trust: it has to carry trueorigin's signature), deps.dev and ecosyste.ms, plus two lists of popular packages ([top-pypi-packages](https://github.com/hugovk/top-pypi-packages), [npm-high-impact](https://github.com/wooorm/npm-high-impact)) used for typo checks. Website checks also use dns.google, IANA's RDAP bootstrap, the domain's own RDAP server and the Public Suffix List. Those see the domain you're checking, nothing else.
- **A project's website field is trusted.** Whoever can edit it on the official repo already controls the repo.
- **GitHub accounts named like a domain.** `python.org` matches github.com/python because of a repo with 5,000+ stars that's over a year old. Faking that means buying stars and then going unnoticed for a year.
- **Patient phishing domains.** A look-alike domain older than 180 days is CAN'T CONFIRM, not NOT OFFICIAL, because old look-alikes are often the project's own (reactjs.org). On TLDs with no registration dates (.io, .sh) a look-alike is NOT OFFICIAL, but only moderately.
- **No typo check for Maven.** Maven Central publishes no download numbers to compare against. Central does verify who owns each group ID, which limits how close a fake can get.
- **Owner overlap decides monorepo siblings.** A package in another package's repo counts as official when the two share an owner. An attacker would have to be added as an owner of the real package first, at which point they can publish to it directly anyway.

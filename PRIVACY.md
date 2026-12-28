# Privacy

trueorigin runs on your machine. It has no server of its own, no account, and no telemetry. Nothing about you or your work is sent to the author.

## What it sends, and where

To check something, trueorigin asks public services about it. Each request contains only the thing being checked: a package name and version, a repository URL, or a domain name. It never sends your code, files, conversation text, or anything that identifies you, other than what any HTTPS request reveals (your IP address and trueorigin's user agent).

| Service | Hosts | Used for | Their privacy policy |
|---|---|---|---|
| npm | `registry.npmjs.org`, `api.npmjs.org` | package details and download counts | https://docs.npmjs.com/policies/privacy |
| GitHub | `api.github.com`, `raw.githubusercontent.com`, `codeload.github.com` | repo details, the package file in a repo, a skill's files, and the list of official skills | https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement |
| PyPI | `pypi.org` | Python package details | https://policies.python.org/pypi.org/Privacy-Notice/ |
| crates.io | `crates.io` | Rust package details | https://www.rust-lang.org/policies/privacy |
| RubyGems | `rubygems.org` | Ruby package details | https://rubygems.org/policies/privacy |
| Packagist | `repo.packagist.org` | PHP package details | none published that we could find; see https://packagist.org/about |
| NuGet | `api.nuget.org`, `azuresearch-usnc.nuget.org` | .NET package details and downloads | https://privacy.microsoft.com/en-us/privacystatement |
| Maven Central | `repo1.maven.org` | Java package details | https://www.sonatype.com/privacy-policy |
| deps.dev (Google) | `api.deps.dev` | signed build provenance and repo details | https://policies.google.com/privacy |
| ecosyste.ms | `packages.ecosyste.ms` | download counts and removed packages | none published that we could find; see https://github.com/ecosyste-ms |
| top-pypi-packages | `hugovk.dev` (GitHub Pages) | list of popular Python packages | https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement |
| Google Public DNS | `dns.google` | whether a domain exists | https://developers.google.com/speed/public-dns/privacy |
| IANA | `data.iana.org` | which RDAP server knows a domain ending | https://www.icann.org/privacy/policy |
| Public Suffix List (Mozilla) | `publicsuffix.org` | which part of a domain someone owns | https://www.mozilla.org/en-US/privacy/websites/ |
| Domain registries | the RDAP server IANA lists for the domain's ending | when a domain was registered | set by each registry |

To check a skill, trueorigin downloads the skill's repository from GitHub as one archive, because the check compares the skill's files with the official copy. The files are read in memory, never run or saved, and their text is never passed on: the answer names files and line numbers only. The list of official skills is one file downloaded from this project's repo on `raw.githubusercontent.com`.

Those are the only hosts it will contact; any other address is refused in the code. If you set `GITHUB_TOKEN`, it's sent to `api.github.com` only, to raise GitHub's rate limit.

## What it reads on your machine

- As a Claude Code hook: the shell command Claude is about to run, and for an edit to a dependency file, that file and any requirements files it includes.
- With `trueorigin scan` or the `scan_project` tool: the dependency files and lockfiles in the folder you point it at. Only files with those names are read.
- When you check a skill folder (`skill:./folder`): the files in that folder.
- With `trueorigin scan --skills`: the skills folders of AI agents in your home folder and the current project (such as `~/.claude/skills` or `.codex/skills`), and the list of Claude Code plugins you've installed, to find their skills. Only those folders are read, and nothing in them is sent anywhere. The comparison with the list of official skills happens on your machine.

## What it keeps

Answers from the services above are cached on your machine for up to 6 hours, so repeat checks are fast: `%LOCALAPPDATA%\trueorigin\cache` on Windows, `~/.cache/trueorigin` elsewhere. Nothing else is stored. Delete the folder at any time, or pass `--no-cache`.

## Contact

Questions: https://github.com/BrendaMoragwa/trueorigin/issues. Security reports: see [SECURITY.md](SECURITY.md).

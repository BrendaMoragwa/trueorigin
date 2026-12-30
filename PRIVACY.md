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

To check a skill, trueorigin downloads the skill's repository from GitHub as one archive, because the check compares the skill's files with the official copy. The files are read in memory, never run or saved, and their text is never passed on: the answer names files and line numbers only. The list of official skills is one file downloaded from this project's repo on `raw.githubusercontent.com`. When the files of an installed skill change, the Claude Code hook downloads the repo that skill was installed from the same way, to see whether the change is in it. GitHub sees a download of that repo and nothing about your copy.

Those are the only hosts it will contact; any other address is refused in the code. A GitHub token is optional, raises GitHub's rate limit, and is sent to `api.github.com` only. The command line takes it from `GITHUB_TOKEN` or `GH_TOKEN`. The Claude Code plugin takes no token and ignores both.

## What it reads on your machine

- As a Claude Code hook: the shell command Claude is about to run (and, to work out whether a command touches trueorigin's own record, the values of the environment variables the command names), and for an edit to a dependency file or an MCP server config (`.mcp.json` and the like), that file and any requirements files it includes. When Claude loads a skill, or you type one as `/name`, the hook reads that skill's folder, and the skills folders it has to look through to find it. Nothing in them is sent anywhere.
- With `trueorigin scan` or the `scan_project` tool: the dependency files, MCP server configs and lockfiles in the folder you point it at. Only files with those names are read. From an MCP config, only each server's command and address are looked at; environment values and headers in it are not read, stored or sent.
- When you check a skill folder (`skill:./folder`): the files in that folder.
- With `trueorigin scan --skills`: the skills folders of AI agents in your home folder and the current project (such as `~/.claude/skills` or `.codex/skills`), and the list of Claude Code plugins you've installed, to find their skills. Only those folders are read, and nothing in them is sent anywhere. The comparison with the list of official skills happens on your machine.

## What it keeps

Answers from the services above are cached on your machine for up to 6 hours, so repeat checks are fast: `%LOCALAPPDATA%\trueorigin\cache` on Windows, `~/.cache/trueorigin` elsewhere. Delete the folder at any time, or pass `--no-cache`.

For each skill that passed the install check, and each skill folder the hook has seen load, it keeps a fingerprint: a hash of the folder's file names and contents, with the skill's name, the folder's path, what was checked (the repo or folder it was installed from) and the day. For a folder it also keeps the names of the files with a hash of each, and a hash of each thing the skill can reach (a web address, a library, an install command). That is how it can tell later that a skill's files changed, and what the change added. The addresses, library names and commands themselves are not stored. The file is `%LOCALAPPDATA%\trueorigin\seals.json` on Windows and `~/.local/state/trueorigin/seals.json` elsewhere, signed with a random key kept apart from it in `~/.config/trueorigin/seals.key`, so that a change made by anything else is noticed. Neither holds file contents, and neither is ever sent anywhere. Deleting both is safe: skills checked before are then treated as ones trueorigin hasn't seen. Deleting or editing `seals.json` on its own is taken as that outside change, and from then on the hook asks once about each skill it has no record of. Setting `TRUEORIGIN_STATE_DIR` puts both files in the folder you name.

Nothing else is stored.

## Contact

Questions: https://github.com/BrendaMoragwa/trueorigin/issues. Security reports: see [SECURITY.md](SECURITY.md).

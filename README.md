# trueorigin for Claude Code

Checks that what Claude Code installs comes from the official source, and stops typosquats, made-up package names, look-alike repos, fake download sites and tampered agent skills before they reach your machine.

Before a shell command runs, it looks at what the command would install, clone, or download and run: `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip` (including `-r requirements.txt`), `uv`, `poetry`, `cargo`, `dotnet`, `git clone`, `gh repo clone`, skill installs (`npx skills add`, `gh skill install`), and install scripts piped into a shell such as `curl ... | sh` or `irm ... | iex`. Before an edit to a dependency file lands (`package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `.csproj`, `pom.xml`, `build.gradle`), it checks the dependencies the edit adds.

It also gives Claude two tools: `verify_source` checks packages, GitHub repos, websites and skills, and `scan_project` checks every dependency a project lists.

## Install

```
/plugin install trueorigin --marketplace BrendaMoragwa/trueorigin
```

In the VS Code extension: type `/`, pick Manage plugins, add the marketplace `BrendaMoragwa/trueorigin`, then install trueorigin.

## What it does

- Not official, or doesn't exist: the command or edit is denied, and Claude is told what the official source is.
- A skill that's blocked (part of it is hidden or harmful) or not checked (it couldn't be read): denied, and Claude is told what was found.
- A skill from a publisher it can't confirm: you're asked first, and the prompt says what was found inside.
- Anything else it can't confirm: it goes ahead, with a note for Claude.
- Everything else, including commands that install nothing: no output, so your normal permission settings apply. It never approves anything on its own.
- If a check can't run (offline, rate limited): it goes ahead with a note. A skill that couldn't be checked is denied, since a skill repo can be made too big to check on purpose. Claude Code allows a hook 60 seconds, and trueorigin answers by 50.

The setting "When a source can't be confirmed" changes the two can't-confirm lines. `note` never asks, `ask` asks about everything, and `official-only` denies it. Fakes and blocked skills are denied whatever you pick. The setting is a list to pick from, which needs Claude Code 2.1.271 or newer.

## Requirements

Node.js 20 or newer on your PATH. Claude Code doesn't ship Node for plugins, and without it nothing gets checked.

## What it reads, sends and keeps

- **Reads:** the shell command Claude is about to run, and for a file edit, the dependency file being edited (plus any `-r` files it includes). Nothing else on disk, and no conversation text.
- **Sends:** only the thing being checked (a package name and version, a repo URL, a domain, or a skill's repo) to the public services below. No account, no API key, no telemetry. Every request is a read-only HTTPS GET. If you set `GITHUB_TOKEN`, it's sent to `api.github.com` and nowhere else.
- **Contacts only these hosts**, fixed in the code: `registry.npmjs.org`, `api.npmjs.org`, `api.deps.dev`, `api.github.com`, `raw.githubusercontent.com`, `codeload.github.com`, `pypi.org`, `crates.io`, `rubygems.org`, `repo.packagist.org`, `api.nuget.org`, `azuresearch-usnc.nuget.org`, `repo1.maven.org`, `packages.ecosyste.ms`, `hugovk.dev`, `dns.google`, `data.iana.org` and `publicsuffix.org`. Website checks also ask the registry's RDAP server for a domain's registration date. Those servers come from IANA's official list at `data.iana.org`, so they depend on the domain's ending.
- **Never** runs anything it checks, downloads a package, clones a repo, or opens a website it's checking.
- **Skills are the one thing it reads.** To compare a skill with the official copy and look for hidden code, it downloads the skill's repo from `codeload.github.com` as one archive and reads the files in memory. It never runs them, saves them, or shows their text to Claude: the answer only names files and line numbers. The list of official skills is one file from this project's repo on `raw.githubusercontent.com`.
- **Keeps:** answers from those services in a local cache (`%LOCALAPPDATA%\trueorigin\cache` on Windows, `~/.cache/trueorigin` elsewhere) for up to 6 hours. Delete the folder at any time.

Privacy policy: https://github.com/BrendaMoragwa/trueorigin/blob/main/PRIVACY.md

## Examples

1. "Install axois" is blocked: npm removed it as malicious, and Claude is pointed to `axios`.
2. "Add reqeusts-toolbelt-pro to requirements.txt" is blocked before the file changes: the name doesn't exist on PyPI.
3. "Is https://get-pytorch.com the official PyTorch site?" comes back DOESN'T EXIST, with pytorch.org as the real one.
4. "Scan this project, including the lockfile" checks every installed package and lists only the problems.

## Settings

- **Ask before unconfirmed installs** (plugin settings, or `TRUEORIGIN_HOOK_STRICT=1`): anything it can't confirm needs your OK. Off by default, since many small real packages have no repo or signed build to prove where they came from.
- **`GITHUB_TOKEN`**: raises GitHub's limit from 60 to 5,000 requests an hour.

## Troubleshooting

- **Nothing is ever checked:** run `node --version`. It needs 20 or newer.
- **"Rate limited by api.github.com":** set `GITHUB_TOKEN`, or wait an hour.
- **A real small package comes back CAN'T CONFIRM:** expected when it has no repo or signed build. It still installs, with a note.
- **Tools missing after an update:** reload the window and start a new chat. `/reload-plugins` doesn't restart MCP servers.

Problems and questions: https://github.com/BrendaMoragwa/trueorigin/issues. Security reports: see SECURITY.md in the repo.

This folder is built from the TypeScript in the repo's `src/` by `npm run build:plugin` at each release, and the release fails if it doesn't match.

# trueorigin for Claude Code

Checks that what Claude Code installs comes from the official source, and stops typosquats, made-up package names, look-alike repos, fake download sites and tampered agent skills before they reach your machine.

Before a shell command runs, it looks at what the command would install, clone, or download and run: `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip` (including `-r requirements.txt`), `uv`, `poetry`, `cargo`, `dotnet`, `git clone`, `gh repo clone`, skill installs (`npx skills add`, `gh skill install`), MCP servers and plugin marketplaces added with `claude mcp add` or `claude plugin marketplace add`, and install scripts piped into a shell such as `curl ... | sh` or `irm ... | iex`. Before an edit to a dependency file lands (`package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `.csproj`, `pom.xml`, `build.gradle`, `.mcp.json`), it checks the dependencies or servers the edit adds.

It also gives Claude two tools: `verify_source` checks packages, GitHub repos, websites and skills, and `scan_project` checks every dependency a project lists.

The plugin runs two things, both `node` on its own files: a hook, and a local MCP server for the two tools. The hook runs before Claude uses Bash, PowerShell, Write, Edit, MultiEdit or a skill, when you type a `/name` command, and after a skill has loaded. Neither one starts another program.

## Install

```
/plugin install trueorigin --marketplace BrendaMoragwa/trueorigin
```

In the VS Code extension: type `/`, pick Manage plugins, add the marketplace `BrendaMoragwa/trueorigin`, then install trueorigin.

Claude Code older than 2.1.275 needs the marketplace added first: `/plugin marketplace add BrendaMoragwa/trueorigin`, then `/plugin install trueorigin@trueorigin`.

## What it does

- Not official, or doesn't exist: the command or edit is denied, and Claude is told what the official source is.
- A skill that's blocked (part of it is hidden or harmful) or not checked (it couldn't be read): denied, and Claude is told what was found.
- A skill from a publisher it can't confirm: you're asked first, and the prompt says what was found inside.
- Anything else it can't confirm: it goes ahead, with a note for Claude.
- A skill that's already installed: its files are read again each time it's used. One that is hidden, harmful or reported as malicious is denied. One whose publisher can't be confirmed loads with a note for Claude, and if its files changed since last time, trueorigin compares them with the repo it came from. You're asked when the change isn't in that repo, or gives the skill something new to run or contact.
- A plugin marketplace nobody vouches for: you're asked first, like a skill. Its skills are read; its plugins' hooks and MCP servers are not.
- A package version with no signed build, from a project that signed the ones before: treated as can't confirm, naming the last signed version. An official package that is merely new gets no output here; the note about new versions is printed by the `trueorigin` command line only.
- A command or edit that touches trueorigin's own record of checked skills: denied.
- Everything else, including commands that install nothing: no output, so your normal permission settings apply. It never approves anything on its own.
- If a check can't run (offline, rate limited): it goes ahead with a note. A skill that couldn't be checked is denied, since a skill repo can be made too big to check on purpose. Claude Code allows a hook 60 seconds, and trueorigin answers by 50.

The setting "When a source can't be confirmed" changes the two can't-confirm lines. `note` never asks, `ask` asks about everything, and `official-only` denies it. Fakes and blocked skills are denied whatever you pick. The setting is a list to pick from, which needs Claude Code 2.1.271 or newer.

## Requirements

Node.js 20 or newer on your PATH. Claude Code doesn't ship Node for plugins, and without it nothing gets checked.

## What it reads, sends and keeps

- **Reads:** the shell command Claude is about to run, and for a file edit, the dependency file being edited (plus any `-r` files it includes). To tell whether a command touches trueorigin's own record, it fills in the environment variables that command names, and sends them nowhere. When a skill is used (Claude loads it, or you type `/name`), that skill's folder, and the skills folders it looks through to find it. When Claude calls `scan_project`, the dependency files and MCP server configs in the folder it names, and the lockfiles if it asks for them. When Claude calls `verify_source` on a skill folder, that folder. Nothing else on disk, and no conversation text.
- **Sends:** only the thing being checked (a package name and version, a repo URL, a domain, or a skill's repo) to the public services below. No account, no API key, no telemetry. Every request is a read-only HTTPS GET. It asks for no token, and doesn't use a `GITHUB_TOKEN` that's already set on your machine.
- **Contacts only these hosts**, fixed in the code: `registry.npmjs.org`, `api.npmjs.org`, `api.deps.dev`, `api.github.com`, `raw.githubusercontent.com`, `codeload.github.com`, `pypi.org`, `crates.io`, `rubygems.org`, `repo.packagist.org`, `api.nuget.org`, `azuresearch-usnc.nuget.org`, `repo1.maven.org`, `packages.ecosyste.ms`, `hugovk.dev`, `dns.google`, `data.iana.org` and `publicsuffix.org`. Website checks also ask the registry's RDAP server for a domain's registration date. Those servers come from IANA's official list at `data.iana.org`, so they depend on the domain's ending.
- **Never** runs anything it checks, downloads a package, clones a repo, or opens a website it's checking.
- **Skills are the one thing it reads.** To compare a skill with the official copy and look for hidden code, it downloads the skill's repo from `codeload.github.com` as one archive and reads the files in memory. This happens when a skill is installed or checked, and again when the files of an installed skill have changed: then it downloads the repo the skill was installed from, and the repo it appears to belong to (three at most). It never runs them, saves them, or shows their text to Claude: the answer only names files and line numbers. The list of official skills is one file from this project's repo on `raw.githubusercontent.com`.
- **Keeps:** answers from those services in a local cache (`%LOCALAPPDATA%\trueorigin\cache` on Windows, `~/.cache/trueorigin` elsewhere) for up to 6 hours. Delete the folder at any time. Also a fingerprint of each skill that passed the install check or that has loaded (hashes, file names, and the repo it was installed from; no file contents), in `seals.json` beside that folder on Windows and in `~/.local/state/trueorigin` elsewhere, signed with a key kept apart from it in `~/.config/trueorigin/seals.key`. Neither leaves your machine.

Privacy policy: https://github.com/BrendaMoragwa/trueorigin/blob/main/PRIVACY.md

## Examples

1. "Install axois" is blocked: npm removed it as malicious, and Claude is pointed to `axios`.
2. "Add reqeusts-toolbelt-pro to requirements.txt" is blocked before the file changes: the name doesn't exist on PyPI.
3. "Is https://get-pytorch.com the official PyTorch site?" comes back DOESN'T EXIST, with pytorch.org as the real one.
4. "Scan this project, including the lockfile" checks every installed package and lists only the problems.

## Settings

- **When a source can't be confirmed** (plugin settings, or `TRUEORIGIN_HOOK_POLICY`): `note` tells Claude and goes ahead, `ask` needs your OK for anything it can't confirm, `official-only` denies it. Unset, skills ask and packages go ahead with a note, since many small real packages have no repo or signed build to prove where they came from.

## Troubleshooting

- **Nothing is ever checked:** run `node --version`. It needs 20 or newer.
- **"GitHub's API limit was reached":** GitHub allows 60 lookups an hour per internet connection, and a repo check uses about two. Past that, repo checks run without fork, age and owner facts until the hour is up. Package and skill checks aren't affected.
- **A real small package comes back CAN'T CONFIRM:** expected when it has no repo or signed build. It still installs, with a note.
- **Tools missing after an update:** reload the window and start a new chat. `/reload-plugins` doesn't restart MCP servers.

Problems and questions: https://github.com/BrendaMoragwa/trueorigin/issues. Security reports: see SECURITY.md in the repo.

This plugin is built from the TypeScript in the repo's `src/` by the release workflow (`npm run build:plugin`) and published to the repo's `plugin` branch, which the marketplace installs from. The compiled files are not kept in the main branch.

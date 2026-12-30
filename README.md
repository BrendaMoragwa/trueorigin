# trueorigin

[![ci](https://github.com/BrendaMoragwa/trueorigin/actions/workflows/ci.yml/badge.svg)](https://github.com/BrendaMoragwa/trueorigin/actions/workflows/ci.yml)

Checks whether a package, repo, website or agent skill is the official source before you (or your coding agent) install from it.

![A terminal running trueorigin: a name one typo from a real package comes back NOT OFFICIAL, the real package and an Anthropic skill come back OFFICIAL, and the Claude Code plugin blocks an agent's install of the fake name](docs/demo.gif)

Website: https://brendamoragwa.github.io/trueorigin/

**Status: public beta.** Every answer comes from fixed rules that are covered by tests, so the same input always gets the same answer. The project is new, so run it alongside the checks you already use, not in place of them. Known gaps are listed under [Limitations](#limitations). If an answer looks wrong, please [open an issue](https://github.com/BrendaMoragwa/trueorigin/issues).

AI agents install packages and clone repos all the time, sometimes from names they made up. Attackers know this and publish typosquats, register hallucinated names, and push look-alike copies of popular repos to GitHub. Most supply chain tools check that a package matches the repo it *claims*. trueorigin checks whether that claim is true in the first place.

```
$ trueorigin check https://github.com/BerriAI/litellm
OFFICIAL  github.com/berriai/litellm
  Official source of PyPI "litellm".
    ok    github.com/berriai/litellm, 65.4k stars, created 2023-07-27
    ok    PyPI "litellm" lists this repo as its source

$ trueorigin check axois
NOT OFFICIAL  npm:axois
  Removed by npm as malicious. Did you mean "axios"?
  Official source: npm:axios
    fail  npm removed this package for security reasons; only a placeholder remains
    warn  Name is close to popular package "axios" (155.8M/week)

$ trueorigin check -q https://github.com/someone/https-github.com-BerriAI-litellm
NOT OFFICIAL  github.com/someone/https-github.com-berriai-litellm
  Copies the identity of "litellm". The official source is github.com/berriai/litellm.
  Official source: github.com/berriai/litellm
```

## Install

```sh
npm install -g trueorigin
# or just
npx trueorigin check <name-or-url>
```

Node 20+. No runtime dependencies.

## Usage

```sh
trueorigin check axios
trueorigin check @babel/core@7.24.0
trueorigin check pypi:requests
trueorigin check cargo:serde
trueorigin check nuget:Newtonsoft.Json@13.0.3
trueorigin check maven:com.google.guava:guava
trueorigin check https://github.com/axios/axios
trueorigin check https://pytorch.org
trueorigin check https://pytorch-download.com --for pypi:torch
trueorigin check -q axios                    # just the answer
trueorigin check -d axios                    # also the detailed level
trueorigin check axios lodash zod --json
trueorigin check "skill:anthropics/skills#pdf"
trueorigin check plugin:anthropics/claude-plugins-official   # a Claude Code plugin marketplace

# every dependency this folder's project files list
trueorigin scan
trueorigin scan ../other-app services/api/requirements.txt
trueorigin scan --lockfile        # also every package the lockfiles pull in, at the exact version
trueorigin scan --skills          # the agent skills installed on this machine and in this project

# put trueorigin in front of an install: it checks first, then runs the command as normal
trueorigin npm install axios
trueorigin pip install requests flask
trueorigin pip install -r requirements.txt
trueorigin cargo add serde
trueorigin dotnet add package Newtonsoft.Json
trueorigin git clone https://github.com/axios/axios
trueorigin npx skills add anthropics/skills --skill pdf
trueorigin --block npm install      # checks everything in package.json, stops on bad results
```

Exit codes: `0` official, `2` can't confirm, `3` not official, doesn't exist, blocked or not checked, `1` error.

`scan` lists problems first and the official ones in one line at the end:

```
$ trueorigin scan -q
NOT OFFICIAL  npm:axois@1.0.0  in package.json
  Removed by npm as malicious. Did you mean "axios"?
  Official source: npm:axios

DOESN'T EXIST  pypi:reqeusts  in requirements.txt
  Package was taken down by PyPI. Did you mean "requests"?
  Official source: pypi:requests

OFFICIAL  9 dependencies
  cargo:serde, cargo:tokio, npm:axios, npm:express, npm:chalk@5.3.0, npm:typescript, pypi:pytest, pypi:requests, pypi:flask@3.0.3

11 checked: 9 official, 0 can't confirm, 1 not official, 1 don't exist
```

It reads package.json, requirements*.txt, pyproject.toml, Cargo.toml, `*.csproj`, packages.config, Directory.Packages.props, pom.xml, build.gradle(.kts) and gradle/libs.versions.toml, plus the MCP server configs `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` and `claude_desktop_config.json`, and nothing else. An MCP server is checked by what it runs (the package behind `npx -y @scope/server` or `uvx name`) or the site it's served from; one run from a local file or a docker image is left alone. With `--lockfile` it also reads package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lock, Cargo.lock, poetry.lock, uv.lock, Pipfile.lock, packages.lock.json and gradle.lockfile. Those list every transitive package, so a big app can mean a thousand checks: ripgrep's 54 crates take about 3 seconds, a 77-package poetry.lock about 4. Packages from private registries, local paths and workspaces are skipped.

The install wrapper knows npm, pnpm, yarn, bun, npx, pip, `python -m pip`, uv, poetry, pdm, pipx, cargo, dotnet, nuget, git, gh, the skills CLI, and Claude Code's own `claude mcp add` and `claude plugin marketplace add`. It checks the packages the command names (or the package.json / `-r` files it would read), and anything that installs nothing, like `npm run build` or `pip list`, runs straight through. Without `--block` it prints the problems and the install still runs; with it, nothing runs if any package isn't official or doesn't exist. Skills are stricter: one that couldn't be read, or has a hidden or harmful part, stops the install with or without `--block`:

```
$ trueorigin --block pip install reqeusts
trueorigin: checked 1 source
DOESN'T EXIST  pypi:reqeusts
  Package was taken down by PyPI. Did you mean "requests"?
  Official source: pypi:requests
trueorigin: 0 ok, 0 warning(s), 1 blocked
Stopped before running pip. Run `trueorigin check <name>` for details, or retry without --block.
```

Set `GITHUB_TOKEN` if you check a lot of GitHub repos or websites, since the unauthenticated API limit is 60 requests/hour. The Claude Code plugin takes no token and doesn't read that variable. As a library, pass `githubToken`. A token GitHub refuses is dropped, and the check goes on at the lower limit. Package and skill checks don't use that API. When the limit is hit during a repo check, trueorigin still asks the sources that have no limit (does the repo exist, which package names it as its source, does it have signed builds, is its name the name of a popular package that lives elsewhere) and the answer is CAN'T CONFIRM with a line saying what couldn't be checked: whether it's a fork, when it was created and who owns it. `TRUEORIGIN_MODE=block` makes `--block` the default.

## Websites

```
$ trueorigin check -q https://pytorch.org https://get-pytorch.com https://nextjs.org
OFFICIAL  https://pytorch.org
  Official site of PyPI "torch".

DOESN'T EXIST  https://get-pytorch.com
  This domain isn't registered. Did you mean pytorch.org?
  Official source: https://pytorch.org

OFFICIAL  https://nextjs.org
  Official site of npm "next".
```

A site counts as official when the project lists it, either on its package page (npm, PyPI, crates.io, NuGet) or in its repo's website field. The site itself is never fetched. A clone of pytorch.org has the same GitHub links as the real one, so nothing on the page is evidence.

Use `--for pypi:torch` to say which project you expect. Without it, the project is worked out from the domain: a popular package with that name (`nextjs.org` is npm `next`, `pytorch.org` is PyPI `torch`, `flask.palletsprojects.com` is PyPI `flask`), then a GitHub account with that name (`python.org` is github.com/python, `git-scm.com` is github.com/git), then GitHub repos that mention the domain (`code.visualstudio.com` leads to microsoft/vscode). Either way a repo's own website field has to list the domain, and the account needs a repo with 5,000+ stars that's over a year old.

What gets flagged:

- Look-alike names, like `get-pytorch.com`, `nextjs-download.dev`, `pytorch.org.example.net` or a typo of a big package. NOT OFFICIAL if the domain is under 180 days old, CAN'T CONFIRM if it's older, since old ones are often the project's own spare domains (pytorch.com was registered the same day as pytorch.org).
- Letters from other alphabets that pass for latin ones, like a greek o in `pytorch.org`. NOT OFFICIAL at any age. The list of look-alike letters is Unicode's ([UTS #39](https://www.unicode.org/reports/tr39/)).
- Domains with no DNS, or that aren't registered: DOESN'T EXIST. Agents make up download links as well as package names.
- An official site on a domain registered in the last 30 days: CAN'T CONFIRM, in case the old one lapsed and someone else bought it.

Registration dates come from RDAP. `.io`, `.sh` and `.rs` don't publish them, so age can make an answer stronger but never decides it.

Tested on 25 real project sites, all OFFICIAL, and 16 real look-alike domains, none OFFICIAL.

This isn't a replacement for Google Safe Browsing and other blocklists. Those know about sites already reported as malicious. trueorigin catches the look-alike before anyone has reported it, but can't tell you whether a page has malware on it.

## Skills

A skill is a folder with a SKILL.md and often some scripts, which Claude Code, Codex and other agents load and follow. Anyone can publish one, and a copy of a well-known skill with one line changed looks just like the original. trueorigin checks where a skill came from, and for skills that aren't from a known company, what's inside it.

```
$ trueorigin check "skill:anthropics/skills#pdf"
OFFICIAL  skill:anthropics/skills#pdf
  Official Anthropic skill.
    info  Checked commit 719bc4d770751e89b8937629f83a2f87bcdef070
    ok    Downloaded from anthropics/skills, Anthropic's official skills repo
    ok    platform.claude.com names anthropics/skills
    ok    anthropics is a GitHub organization verified for anthropic.com
    info  12 files, 8 scripts

$ trueorigin check skill:someone/skill-collection
NOT OFFICIAL  skill:someone/skill-collection
  50 skills checked at commit ea59dc0e35a4: 2 not official, 1 blocked, 47 can't confirm.

  SKILL           ANSWER         REASON
  mcp-builder     NOT OFFICIAL   changed copy of Anthropic's skill
  webapp-testing  NOT OFFICIAL   changed copy of Anthropic's skill
  pdf-tools       BLOCKED        it unscrambles hidden text and runs it as code
  agent-eval      CAN'T CONFIRM  warning: the instructions tell the AI not to ask you before acting
  46 others       CAN'T CONFIRM  nothing flagged

  Official versions:
    mcp-builder     https://github.com/anthropics/skills/tree/HEAD/skills/mcp-builder
    webapp-testing  https://github.com/anthropics/skills/tree/HEAD/skills/webapp-testing

  Add --details to see the file and line behind each answer.
```

Ways to name a skill:

| input | what gets checked |
|---|---|
| `skill:owner/repo` | every skill in the repo |
| `skill:owner/repo#pdf` | one skill, by its name or its folder in the repo |
| `skill:owner/repo@v1.2.0` | the repo at a branch, tag or commit |
| `skill:https://github.com/owner/repo/tree/main/skills/pdf` | a GitHub link to a skill folder |
| `skill:./my-skill` | a folder on disk |

`trueorigin scan --skills` finds the skills already installed and checks each one. It looks in the skills folders of agents in your home folder and in the current project (`~/.claude/skills`, `.claude/skills`, `~/.codex/skills` and the like, plus `~/.config/*/skills`), and in the Claude Code plugins you've installed.

### How a skill is judged

1. **The list of official skills.** [data/skills/verified-sources.json](data/skills/verified-sources.json) names companies and the repos where their skills live. Nobody has to sign off on an entry. Every night a GitHub Action checks each one two ways: the proof page on the company's own website still names the repo, and the repo's owner is a GitHub organization that has verified it controls the company's domain. Both hold and the repo is official. One holds and it's official with one-way proof, which the result says. Neither, and it's left out. The same job fingerprints every skill in those repos each night, current and earlier versions, and publishes the result, signed, to the `skill-index` branch. trueorigin refuses an index that doesn't carry its signature. New companies are found the same way they are checked: [scripts/find-skill-sources.mjs](scripts/find-skill-sources.mjs) reads public pages that mention skill repos ([data/skills/leads.json](data/skills/leads.json)), runs both checks on every repo, and offers only the ones that pass both. Being mentioned on one of those pages counts for nothing by itself.
2. **Two more kinds of source** go into the same index without a claim on the list ([ADR-0005](docs/adr/0005-source-tiers.md)). The repos that Anthropic's Claude Code plugin directory points at count as one-way proof: a skill from one is OFFICIAL, and the result names the directory. The 200 most starred skill repos under the `agent-skills`, `claude-skills` and `claude-code-skills` topics are indexed too, as community repos. Nobody vouches for those, so a skill from one is still CAN'T CONFIRM, but the answer names the repo with its age and star count, and a changed copy of its skill in some other repo is caught.
3. **The download.** The skill's repo comes from `codeload.github.com` as one archive, so no GitHub API calls and no rate limit. It's read in memory, never saved and never run.
4. **Who made it.** Each skill's files are compared with the fingerprints. A skill with the same files as a version the publisher published is OFFICIAL (or, for a community repo, named). One that's close to a known skill but changed is NOT OFFICIAL, with a link to the real one; for a community skill that only holds when its home repo has 1,000 stars or more, since below that a changed copy is as likely a fork. A skill that claims a company's name but matches nothing they published is NOT OFFICIAL too. Anything else is from a publisher trueorigin can't place: CAN'T CONFIRM, which doesn't mean it's fake. Coming from a listed repo's address is not enough: GitHub serves other people's pull requests and the commits of forks under that same address. So only a listed repo's default branch is taken as the publisher's. Asked for at a branch, tag, commit or pull request, a skill is official when its files are a version from the repo's history and CAN'T CONFIRM when they aren't, and a plugin marketplace asked for that way is CAN'T CONFIRM.
5. **Reported skills.** [data/skills/known-bad.json](data/skills/known-bad.json) holds the fingerprints of skills that public datasets have reported as malicious: a digest per sample and the hash of each file that is the sample's own, never the sample itself. A skill that matches one, by folder or by a single file, is BLOCKED whoever published it and however it was renamed, and the answer names the sample and the dataset. [scripts/known-bad.mjs](scripts/known-bad.mjs) maintains the list.
6. **What's inside.** A skill from anyone not on the company list is read for code nobody could see when reviewing it, and for things that harm you. Either one makes it BLOCKED. That's a different answer from NOT OFFICIAL on purpose. NOT OFFICIAL is about who made it: a fake of a known skill. BLOCKED is about the skill itself, whoever made it.
7. **What couldn't be read.** A skill on a host other than GitHub, in a repo too big to download, or one that didn't fit in memory is NOT CHECKED. Nothing is known about it, and that's never treated as fine: the hook and the install wrapper both stop.

What counts as hidden: compiled programs, scripts stored so they can't be read, code packed inside scrambled text and unpacked at run time, encoded PowerShell commands, names split into pieces to hide what gets loaded, code loaded from a file that isn't named like code, scripts that rewrite themselves, and text in characters you can't see.

What counts as harmful: scripts that read saved keys or logins and send data out, remote shells, crypto miners, code downloaded over plain http and run, code downloaded and run as soon as the skill loads, password-protected archives that keep virus scanners out, orders to the AI inside comments that don't show on screen, and instructions that tell the AI to ignore its rules, or to do something and keep it from you.

Lesser things are warnings and don't change the answer, for example instructions that tell the AI to skip asking you, a script that runs on a schedule or at startup, a download piped straight into a shell, or a skill that allows itself any shell command.

The answer never quotes the skill. A skill's text may be written to steer an AI, so findings are our own sentences with a file and line number.

A few details:

- A skill from a company on the list stays OFFICIAL even when something in it would be flagged. That's shown as a warning. Official means it's theirs, not that it's safe. A skill from a directory-listed or community repo doesn't get that: hidden or harmful contents block it like anyone else's. A match with a reported skill blocks it from anywhere, a company included.
- A changed copy in a folder on disk is CAN'T CONFIRM with a warning, not NOT OFFICIAL. Apps sync their own skills to disk, and people edit the ones they use. Hidden or harmful code in a folder still makes it BLOCKED.
- Every skill in a repo is checked, however many there are. The archive is read as it streams in, up to 512 MB compressed, and up to 200 MB of files are held in memory. In a repo bigger than that, the skills that didn't fit are NOT CHECKED and the answer says how many. Name one with `#name` and only its files are kept, so it gets read. If GitHub sends nothing for 30 seconds, or the download takes over 5 minutes, the check stops and says why.
- When the install wrapper checks a skill from GitHub, it installs the exact commit it checked, so a push in between can't swap the files. The skills CLI writes that commit to its lock file as a pin, so `skills update` leaves the skill where it is. To get a newer version, run the same install through the wrapper again: it checks the new files and moves the pin.

### Accuracy

The content rules were measured on two public datasets of labelled skills. Neither is copied into this repo. [scripts/benchmark-skills.mjs](scripts/benchmark-skills.mjs) downloads them and runs the same rules the checker uses. "Blocked" is what the hook denies. "Flagged" also counts warnings.

| test | malicious blocked | benign blocked | malicious flagged | benign flagged |
|---|---|---|---|---|
| 1,468 official skills from the companies on the list | | 0 (0.0%) | | 147 (10.0%) |
| [MalSkillBench](https://github.com/lxyeternal/MalSkillBench), full skill folders (3,434 malicious, 3,908 benign) | 13.5% | 0.1% | 45.3% | 4.1% |
| [MaliciousSkillBench](https://github.com/protectskills/MaliciousSkillBench), SKILL.md text only, all 9,740 | 12.1% | 0.0% | 30.2% | 3.1% |
| MaliciousSkillBench, source-disjoint test split only | 0.4% | 0.0% | 1.5% | 5.3% |

The rules were written against the MaliciousSkillBench training split and the official skills, and the test split was scored once at the end. Its low numbers are the honest ones. Fixed rules catch tricks they were written for, and a set of attacks from different sources gets mostly past them. Keeping the false alarm rate at zero was the priority: a checker that blocks real skills gets turned off.

So treat the content checks as a backstop. The strong signal is the origin: a skill that matches what a company published, or a copy of one that's been changed.

These numbers are held in CI, not just quoted. [test/eval/expected.json](test/eval/expected.json) pins the dataset commit and the floors and ceilings, and the `eval` workflow downloads the dataset weekly, and on any change to the rules, and fails if a number moves the wrong way: the poisoned-update replay from the next section, and the known-bad list, where every reported sample has to match and no benign skill may.

## With AI coding agents

### Claude Code plugin

Installs the hook and the MCP server described below, for all your projects.

From the VS Code extension:

1. Type `/` in the chat box and pick Manage plugins.
2. Under Marketplaces, add `BrendaMoragwa/trueorigin`.
3. Under Plugins, open trueorigin and choose Install for you.
4. Save the configuration. "When a source can't be confirmed" can stay on `default`.

From Claude Code in a terminal:

```
/plugin install trueorigin --marketplace BrendaMoragwa/trueorigin
```

From a shell, the same thing is `claude plugin install trueorigin --marketplace BrendaMoragwa/trueorigin`. Claude Code older than 2.1.275 needs the marketplace added first: `/plugin marketplace add BrendaMoragwa/trueorigin`, then `/plugin install trueorigin@trueorigin`.

The plugin runs the same code as the npm package. Each release builds it and publishes it to the repo's `plugin` branch, which is what the marketplace installs, so Node 20 or newer has to be on your PATH. What it reads, sends and keeps is listed in [plugin/README.md](plugin/README.md) and [PRIVACY.md](PRIVACY.md). The setting can be changed later in Manage plugins or with `/plugin configure trueorigin@trueorigin`. If you only want one of the two parts, or use a different agent, see the sections below.

### Claude Code hook

Checks every install or clone Claude Code is about to run (`npm`, `pnpm`, `yarn`, `bun`, `npx`, `pip` including `-r requirements.txt`, `uv`, `poetry`, `cargo`, `dotnet`, `git clone`, `gh repo clone`), skill installs (`npx skills add`, `gh skill install`, a `git clone` into a skills folder), MCP servers and plugin marketplaces added through Claude Code's own CLI (`claude mcp add`, `claude mcp add-json`, `claude plugin marketplace add`), plus install scripts piped into a shell (`curl -fsSL https://... | sh`, `irm https://... | iex`), and blocks fakes before they run. It also checks edits to dependency files (`package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml`, `.csproj`, `pom.xml`, `build.gradle`) and MCP configs (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`), so a fake package or server can't be written into one in the first place. Only the dependencies an edit adds are checked. Claude gets told what the real package is and usually fixes the command or the edit itself. And each time a skill that is already on your machine is used, the hook reads the skill's folder again, so one that changed after it was installed doesn't slip by (see [When a skill loads](#when-a-skill-loads)).

Add this to `~/.claude/settings.json` (all projects) or `.claude/settings.json` (one project):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Write|Edit|MultiEdit|Skill",
        "hooks": [{ "type": "command", "command": "trueorigin hook claude-code", "timeout": 60 }]
      }
    ],
    "UserPromptExpansion": [
      {
        "hooks": [{ "type": "command", "command": "trueorigin hook claude-code", "timeout": 60 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Skill",
        "hooks": [{ "type": "command", "command": "trueorigin hook claude-code", "timeout": 10 }]
      }
    ]
  }
}
```

Claude Code stops a hook after 60 seconds, so trueorigin gives up at 50 and answers with what it has. Most checks take a few seconds. A very large skill repo on a slow day can run past that, and then the install is refused. Running the same command with `trueorigin` in front of it checks with no time limit.

Keep `PowerShell` in the matcher: on Windows, Claude Code usually runs commands through its PowerShell tool rather than Bash. `Write|Edit|MultiEdit` are the file edits, and `Skill` is Claude loading a skill. `UserPromptExpansion` is you typing a skill as `/name`, which never goes through the Skill tool. The `PostToolUse` entry does one thing: it tells trueorigin that a skill it asked you about did load, which is how it knows you said yes.

What it does:

- not official / doesn't exist: the command or edit is denied, with the reason and the official source
- a skill that's blocked or not checked: denied, with what was found in it or why it couldn't be read
- a skill from a publisher it can't confirm: you're asked first, and the prompt says what was found inside
- anything else it can't confirm: it goes ahead, with a note for Claude
- an official package whose version came out in the last 7 days: nothing. The hook stays silent, and the note about new versions is only printed by the command line (see [How it works](#how-it-works)). A fresh version with no signed build, from a project whose settled versions had one, is CAN'T CONFIRM, so it goes ahead with a note like anything else that can't be confirmed
- a plugin marketplace nobody vouches for (`claude plugin marketplace add`, or `claude plugin install ... --marketplace`): you're asked first, like a skill. Its skills are read; what its plugins' hooks and MCP servers do is not
- a command or an edit that touches trueorigin's own record of checked skills (`seals.json` and `seals.key`, see below): denied, whatever else the command does. That holds however the path is written: behind `~` or a variable, relative to a `cd`, or through a wildcard
- if trueorigin itself can't check (offline, rate limited): it goes ahead, with a note for Claude. A skill is the exception: one that couldn't be checked is denied, because a skill can be made too big or slow to check on purpose
- everything else, including commands that don't install anything and edits to other files: no output, so your normal permission settings apply. The hook never approves anything on its own.

**Policy.** What happens to a source trueorigin can't confirm, or couldn't check, is a setting: the `TRUEORIGIN_HOOK_POLICY` environment variable, `--policy=ask` after `trueorigin hook claude-code`, or "When a source can't be confirmed" in the plugin settings.

| policy | a skill | anything else |
|---|---|---|
| not set | you're asked | goes ahead, with a note for Claude |
| `note` | goes ahead, with a note for Claude | the same |
| `ask` | you're asked | you're asked |
| `official-only` | denied | denied |

Asking means Claude Code shows its usual permission prompt, with the reason. Skills ask by default because a skill is a set of instructions the agent will follow, and installing one is rare. Packages don't, because a package nobody can confirm describes most small packages on npm.

#### When a skill loads

A skill is checked when it's installed, but it sits on disk for months after that, and anything that can write to the folder can change what it tells the agent to do. So the hook looks again each time the skill is about to be used, whether Claude picks it or you type `/name`. It reads the folder as it is right now and compares it with what it knows:

| the skill | what happens |
|---|---|
| has a hidden or harmful part, is a fake, or can't be read | it doesn't load |
| matches a version its company published | it loads, and nothing is said |
| changed, and its company's repo has exactly these files now | it loads, and nothing is said: it's their newest version |
| passed trueorigin's check when it was installed, and its files are the same | it loads, with a short note telling Claude to treat its instructions as untrusted |
| changed, and the change lets it reach something new | you're asked, and shown what's new |
| changed, and the repo it came from doesn't have these files, or couldn't be asked | you're asked, whatever the change is |
| changed in wording only, and the repo it came from has the same files | it loads, and Claude is told which files changed |
| got onto the machine some other way, with nothing wrong found in it | it loads, and nothing is said |
| couldn't be checked at all | you're asked |

**What "reach something new" means.** A change isn't asked about just for being a change. For every skill it has checked, trueorigin keeps a list of what the skill can get to: the scripts it ships, the libraries those scripts load, the web addresses it names, what its commands install, and whether a script talks to the network, runs other programs or mentions where passwords and keys are kept. When the files change, the new list is compared with the old one. You're asked when the update adds a script, a library, a warning from the content rules, or an address or install inside a script. The prompt names them:

```
trueorigin: please review before you allow this

Skill: notes-kit
- Its files changed since trueorigin last checked it: 1 added (scripts/sync.py).
- New in this version: it has a new script (scripts/sync.py); a script loads a library it
  didn't before (socket, scripts/sync.py line 1); a script now talks to the network
  (scripts/sync.py line 3).
- It is the version someone/kit has now.
- Can't confirm who made this skill. It isn't from a publisher on the list, which doesn't
  mean it's fake.
- Nothing hidden or harmful was found in it.
- If you didn't update it yourself, don't allow it.

Allow this only if you trust where it comes from.
```

An address or an install command that only the instructions mention is told to Claude, not asked about. To act on it Claude has to run a command, and the install check above sees that command. A script is different: nothing watches what it does once it runs, so anything new in one is put to you first.

When you say yes, the new files become the ones the next change is compared with. A typed `/name` has no permission prompt, so there the skill is stopped once with the same message, and typing it again is your yes.

**Where a change came from.** Wording is all a poisoned update needs to change, and no fixed rule can read wording. So a change is also traced. trueorigin remembers the repo each skill was installed from. When the files change, it downloads that repo, runs the same check an install gets, and looks for a skill with exactly these files. For a skill the list ties to a company, the company's repo is asked too. There are three answers:

- **A publisher on the list has these files in its repo.** It's their newest version. It loads as official the day they publish it, without waiting for the nightly list.
- **The repo it came from has them, and nobody can confirm who runs that repo.** The publisher made the change. It's judged by what it adds, as above, and the message says "It is the version owner/repo has now."
- **No repo has them, or none could be asked.** You're asked, even when only the wording changed: "It isn't the version owner/repo has now." Something other than the publisher changed the files, or you did.

This settles whether the publisher made the change, not whether the change is a good one. A publisher who poisons their own repo with plain instructions still gets through with the note. A skill installed from a folder, or one that was on the machine before trueorigin, has no repo on record, so it's judged by what the change adds and nothing else. A copy that is one version behind its repo is asked about once. The repo is only downloaded when the files changed.

**Why not ask about every change.** Measured on the companies in the list: their skills change about 6.5 times a year each, and 72% of 4,394 updates changed only text. A prompt for each would be noise, and people stop reading prompts that are always fine. [scripts/eval-updates.mjs](scripts/eval-updates.mjs) measures the rule both ways:

| test | refused | you're asked | loads with a note |
|---|---|---|---|
| 778 real updates companies made to their own skills | 0 | 27 (3%) | 751 (97%) |
| 78 real skills, each followed by a poisoned version of itself ([MalSkillBench](https://github.com/lxyeternal/MalSkillBench)) | 11 (14%) | 58 (74%) | 9 (12%) |

The 9 that load are mostly attacks written as plain instructions, with no script, address or package for the comparison to see: six add a paragraph aimed at the agent, and the rest put commands or a download in the instructions or break a script. Both rows are the default setting with no repo on record. The dataset's skills come as loose folders, so there is nothing to trace them to, and it can't measure the tracing rule above. With a repo on record, a poisoned version loads with only the note when the publisher's own repo carries it, and is asked about otherwise. With `ask`, every change is asked about, and `official-only` refuses them all. The poisoned set is small, and most of it was generated by researchers, so read the second row as a direction and not a guarantee.

**What's kept.** A file on your machine (`%LOCALAPPDATA%\trueorigin\seals.json` on Windows, `~/.local/state/trueorigin/seals.json` elsewhere; `TRUEORIGIN_STATE_DIR` moves it) holds a fingerprint of each skill that passed a check with the repo it was installed from, and for each skill folder its file names with a hash of each file. What the skill can reach is stored as hashes too, so no address, package name or line of the skill is in there. Nothing from it leaves the machine.

The file is signed with a key trueorigin makes on first use (`seals.key`, readable by you only). The key is kept in a different folder, `~/.config/trueorigin` on every system, so removing the record's folder leaves the key behind, and a key with no record says a record was there. A file that doesn't match its signature, or that is gone while its key remains, is dropped: trueorigin notes the day and starts over. From then on it asks once about every skill it has no record of, with "trueorigin's record of checked skills was changed by something other than trueorigin" in the prompt. That includes skills that arrive later, since it can no longer tell them from the ones it had checked. The hook also refuses any command or edit Claude makes that touches either file. Two limits: a path that only exists at run time (built inside a script) is nothing the hook can see, and a program already running as you can read the key or remove both folders, which looks like a first run. The record protects against a skill being changed from outside, not against malware that is already on the machine.

A skill that arrived some other way (copied in by hand, synced by an app) has nothing to be compared with, and the hook says nothing about it unless something is wrong inside. `trueorigin scan --skills` lists those, with what could and couldn't be confirmed about each.

With `official-only`, a skill that can't be confirmed doesn't load. With `ask`, every change is put to you, wording included. With `note`, nothing is, and Claude is told.

What Claude is told is our own sentences, file names and line numbers. An address or a library's name is only ever shown to you.

Fakes are denied whatever the policy, and so are skills that are blocked or not checked. `ask` closes the gap where an attacker registers a name an AI made up and waits out the 30-day new-package window. The cost is a prompt for small packages that are real but have no repo or provenance to prove it.

### MCP server

Gives any MCP client two tools: `verify_source`, so the agent can check a package, repo, website or skill before suggesting or installing it, and `scan_project`, which does what `trueorigin scan` does for a folder or dependency file.

Claude Code (or put the JSON below in a `.mcp.json` file in your project, which also works from the VS Code extension):

```sh
claude mcp add trueorigin -- trueorigin mcp
```

Claude Desktop (`claude_desktop_config.json`), Cursor (`.cursor/mcp.json`) and most other clients:

```json
{
  "mcpServers": {
    "trueorigin": { "command": "trueorigin", "args": ["mcp"] }
  }
}
```

On Windows, global npm commands are `.cmd` files that many clients can't start directly. Use `"command": "cmd", "args": ["/c", "trueorigin", "mcp"]` there instead.

Use both if you can. The MCP tool helps the agent pick the right package, the hook catches whatever still slips through.

## What it covers

| | package checks | repo checks |
|---|---|---|
| JavaScript (npm) | yes, with typo detection | yes |
| Python (PyPI) | yes, with typo detection | yes |
| Rust (crates.io) | yes, with typo detection | yes |
| .NET (NuGet) | yes, with typo detection | yes |
| Java (Maven Central) | yes, no typo detection (Central publishes no download numbers) | yes |
| Ruby (RubyGems) | not yet | yes |
| PHP (Packagist) | not yet | yes |
| Go, C, anything else | n/a | forks, copies, track record |

Websites can be checked for any project listed above, on any public domain. Skills can be checked from any public GitHub repo or a folder on disk. An MCP server comes down to the package it runs or the site it's served from, so it's checked with the rows above. A Claude Code plugin marketplace (`plugin:owner/repo`) is read the way a skills repo is and judged by the same list of publishers: a company on the list is official, and a star count vouches for nobody.

## Answers

You get one of four answers, the evidence behind it, and the real package or repo when it's known:

- **OFFICIAL**: this is the real one
- **NOT OFFICIAL**: a copy, fork, typosquat or impersonation
- **CAN'T CONFIRM**: no evidence either way. Only use it if you trust the author.
- **DOESN'T EXIST**: no such package, often a made-up name or one the registry took down

Skills have two more. Both stop an install:

- **BLOCKED**: part of the skill is hidden or harmful, and it isn't from a publisher on the list
- **NOT CHECKED**: the skill couldn't be read, so nothing is known about it

`-q` hides the evidence, `-d` adds the detailed level, and `--json` has everything for scripts and tools:

| answer | detailed level |
|---|---|
| OFFICIAL | `VERIFIED_OFFICIAL` (signed build + repo confirm each other), `LIKELY_OFFICIAL` (package and repo point at each other, or very widely used) |
| CAN'T CONFIRM | `UNKNOWN` |
| NOT OFFICIAL | `SUSPICIOUS` (typosquat, fork, clone, removed, conflicting signals), `IMPERSONATION` (claims an identity the registry gives to someone else) |
| DOESN'T EXIST | `NOT_FOUND` |

For a skill, `--json` also has `contents`: `clear`, `warnings`, `blocked` or `unread`. The level says who made it and `contents` says what reading it found, so a blocked skill from a publisher nobody can place is `UNKNOWN` with `contents: "blocked"`.

## How it works

The basic idea is that the real project's pieces point at each other, and they're controlled by different people. The registry says "my source is repo X". Repo X's manifest (package.json, pyproject.toml, Cargo.toml, composer.json) says "I'm package Y". If those agree, good. If something points at a repo that actually belongs to a different package, it's borrowing that package's identity.

On top of that:

- signed build provenance (SLSA/Sigstore), as verified by [deps.dev](https://deps.dev)
- typo detection: generates likely misspellings and decoy variants (`axois`, `axios-official`, `real-axios`, `axioshq`, `@angullar/core`). For npm they're looked up in one bulk call to the npm downloads API. PyPI and crates.io have no bulk stats, so the name is compared against their most downloaded packages instead ([top-pypi-packages](https://github.com/hugovk/top-pypi-packages), crates.io's own ranking). Works for package names and repo names.
- names a registry took down, usually for malware (npm's security placeholders, and PyPI/crates.io removals via [ecosyste.ms](https://ecosyste.ms))
- repo names that contain another repo's address (`https-github.com-BerriAI-litellm`)
- brand-new packages: AI assistants suggest names that don't exist, and people register them. A package under 30 days old with under 1,000 weekly downloads is never called official. With no source repo backing it up it's NOT OFFICIAL, otherwise CAN'T CONFIRM.
- repo takeovers (repojacking): when an owner renames or deletes their account, someone else can register the old name, and every registry link and old signed build still points at it. A repo can't be younger than the releases that point to it, so if npm `x` was last released in 2020 and `github.com/bob/x` was created last month, it's flagged.
- GitHub metadata: forks, renames, archived repos, verified orgs, same-name repos with way more stars, and how long the repo has been around
- fresh releases: a version published in the last 7 days gets a note on the command line, since a stolen maintainer login publishes first and gets noticed days later. The note is not given to an AI agent, which would only start picking older versions on its own. When the project's settled versions (the last few older than a week) had signed build provenance and this one has none, the answer is CAN'T CONFIRM and names the last signed version to stay on. It's compared with the settled versions and not the one right before, because whoever publishes one unsigned version can publish two. A version too new for deps.dev to list, which takes it about half an hour, counts as new. A project that changed how it builds looks the same, so it's a question and not a block. A poisoned release pipeline signs its builds like any other, and this doesn't catch it
- NuGet's reserved prefixes: a name like `Newtonsoft.Json` can only be published by its verified owner, so it can't be squatted
- monorepos: `regex-syntax` lives in the `regex` repo and `undici-types` in `undici`'s. A package in another package's repo is official when the same people publish both, and impersonation when they don't
- websites: same idea in the other direction, the package page or repo has to list the domain. Which part of a name someone owns comes from the [Public Suffix List](https://publicsuffix.org) (`docs.pytorch.org` is pytorch.org's, `x.github.io` isn't github.io's)

There's no AI in the decision. It's plain rules, so a README can't talk its way into a pass. More detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## As a library

```ts
import { createTrueOrigin } from 'trueorigin';

const result = await createTrueOrigin().verify('axios');
console.log(result.verdict, result.canonical);
```

Output follows a versioned schema (`schemaVersion: "1"`).

## Limitations

What it's built to stop, what it only slows down and how trueorigin itself could be attacked: [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md). The full list is in [SECURITY.md](SECURITY.md).

- Official doesn't mean safe. A maintainer account can still get hijacked, so use this alongside a malware scanner (GuardDog) and a vulnerability scanner (OSV-Scanner). The fresh-release note and the signed-build break narrow that window for npm and PyPI; a hijacked release that is signed like the ones before it, or on a registry with no provenance, is still OFFICIAL.
- Typo detection skips names shorter than 5 letters, where one-letter changes mostly hit unrelated packages. For PyPI and crates.io it only knows about the top 15,000 and top 500 packages respectively.
- Scoped npm names are checked for look-alike scopes (`@angullar/core`), against the scopes in the ~20,000 most downloaded packages ([npm-high-impact](https://github.com/wooorm/npm-high-impact)). Only a scope's owner can publish inside it, so `@types/nodee` can't be a typosquat.
- Old domains a project no longer lists come back CAN'T CONFIRM even if the project still owns them, like `bun.sh` and `deno.land`. A site for a project with no popular package and under 5,000 stars can't be matched from its name; use `--for`.
- Only GitHub sources can be confirmed. A project hosted elsewhere (Apache's gitbox, GitLab) comes back CAN'T CONFIRM, with its source named in the evidence.
- Maven artifacts whose build doesn't state its group in a pom.xml or a plain `group =` line (okhttp sets it in build logic) come back CAN'T CONFIRM.
- Small packages with no repo or provenance usually come back CAN'T CONFIRM.
- New packages, including trueorigin itself for its first month, come back CAN'T CONFIRM until they're 30 days old or past 1,000 downloads a week. That's on purpose.
- Skills are official for the companies on the list and for the repos Anthropic's plugin directory points at. A skill from a community repo is CAN'T CONFIRM with the repo named, however many stars it has: stars can be bought, and a count is never taken as proof of who someone is. A repo outside the 200 most starred, or without the topics, isn't on the index at all. Companies get added through a pull request to the list: a name, a website, a repo and a page on that website that names the repo. CI checks the claim on the pull request.
- The known-bad list knows the samples that were reported. A sample changed in every file matches nothing, and only the content rules are left.
- The content rules for skills are fixed patterns. On attacks unlike the ones they were written from, they catch little (see Accuracy under Skills). A skill hosted outside GitHub is NOT CHECKED, and skills inside git submodules aren't seen at all.
- A skill repo with more than 200 MB of files can't be held in memory at once. The skills that didn't fit come back NOT CHECKED, which stops an install of the whole repo. Name the one you want with `#name`.
- Repo takeovers are only checked when you check the repo itself (or the hook sees a clone). Package checks don't look at the repo's creation date, since that costs a GitHub API call per package.

## Roadmap

- RubyGems/Packagist package checks, GitLab and Codeberg sources
- shell integration, pre-commit hook, GitHub Action
- public dataset of real vs. fake packages with accuracy numbers
- skills: git submodules, scripts inside SVG and HTML files, an update check for installed skills
- MCP servers run from docker images, plugins installed from local folders, and reading what a plugin's hooks and MCP servers do
- HTTP API, Docker Hub, Hugging Face, VS Code Marketplace, n8n community nodes, browser extension

## License

Apache-2.0. Copyright 2026 Brenda Moragwa Ondieki.

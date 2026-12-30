# Threat model

What trueorigin is meant to stop, what it only slows down, and what it doesn't touch. This is the short map. The details, with numbers, are under "Known limitations" in [SECURITY.md](../SECURITY.md).

## The question it answers

trueorigin answers one question: is this the copy its real publisher put out? It does not answer whether the publisher's code is safe to run. A package from a hijacked maintainer account is still the official package.

For skills it also reads the files with fixed rules, because a skill is instructions for an agent and has no registry behind it. That reading is a second check, not the main one.

## What it's built to stop

| Someone who | Does this | What stops it |
|---|---|---|
| has no tie to the project | registers a name one typo away, a name an AI made up, a copy of the repo, or a look-alike domain | the registry, the repo and the website have to point at each other; name, age and download rules catch what doesn't |
| copies an official skill and edits it | publishes the copy under their own repo, or swaps it on disk | fingerprints of every version in the publisher's history, from a signed index. An edited copy is caught however it was edited |
| opens a pull request to a company's repo | hands out the pull request's address, which GitHub serves under the company's name | only the history of the default branch counts as the publisher's |
| already got a skill installed | changes it later so it can reach more (a new script, address or install) | the skill is checked again each time it loads, and the user is asked about what was added |
| writes instructions into a skill aimed at the agent reading the result | hopes trueorigin repeats them | a skill's text never reaches the output. Findings are fixed sentences with a file and a line |
| can change what a download returns | serves a different index | the index is signed, and the public key is in the code |
| republishes a skill already reported as malicious | uses a new name or repo | reported samples are kept as fingerprints and block from any source |

## What it only slows down

- **A stolen maintainer login.** A fresh version without the project's usual signed build comes back "can't confirm", on npm and PyPI. A release signed like the ones before it passes.
- **A patient attacker.** A look-alike that sits for months and collects downloads or stars ends up "can't confirm", not "not official".
- **Harm written in ordinary words.** The content rules are patterns. On a benchmark they weren't written from, they block 13.5% of malicious skills. They are a floor.
- **An unknown publisher who poisons their own skill with words alone.** An update that only rewrites the instructions adds nothing the load check can see. In a replay of 78 poisoned updates, 9 loaded with only a note to the agent.

## What it doesn't stop

- **The real publisher.** A company on the list is taken at its word. If its repo or build is taken over, its skills stay official. A match with a reported sample is the one thing that still blocks them.
- **A plugin's hooks and MCP servers.** A marketplace check reads the skills and names the publisher. What the hooks run and what the servers do is not read, and the result says so.
- **Anything already running as you.** The local record of checked skills is signed, but a program with your permissions can read the key.
- **Installs the hook can't see.** A package name in a variable, a command built at run time, an install inside a script.

## What it trusts

- The registries, GitHub, deps.dev and TLS to those hosts.
- A company's own website, and GitHub's Verified badge for an organization's domain. Together they decide which repos are a company's.
- The machine it runs on, and its own cache folder.

## trueorigin as a target

A tool that says "official" is worth attacking. This is what stands in the way, and what doesn't.

| Path | In the way | Left open |
|---|---|---|
| publish a bad npm release | a release is only staged from a version tag, with provenance. It goes live when the maintainer approves it with 2FA | the maintainer's npm account and second factor |
| push a bad plugin build | the `plugin` branch is only written by a job the maintainer approves, and the job stops if that rule is missing | the maintainer's GitHub account |
| sign a bad index | the key is a secret in a GitHub environment that only runs from `main` can use. It is in no file | whatever is on `main` gets signed that night. A change to the list or to the build script needs CI to pass, not a second person |
| serve an old index | the branch can't be rewritten or deleted | an older signed file pushed as a new commit would be accepted. The code doesn't check the index's age |
| swap a dependency | there are no runtime dependencies. Actions are pinned by commit | the one build tool, TypeScript, at the version in the lockfile |

The weak point is plain: one maintainer, one GitHub account. The index is the fastest path, because a change on `main` reaches every installed copy within a day with no release and no approval step.

If that matters for how you use it:

- pin a version of trueorigin, and read the diff before moving to the next
- set `TRUEORIGIN_SKILL_INDEX` to a copy of the index you have looked at. It is then used as it is, and nothing published later reaches you

## The index format

An installed release downloads the index file named after the format it reads, so a new format doesn't break the releases already out there. See [ADR-0006](adr/0006-index-format-in-the-file-name.md).

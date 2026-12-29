# ADR-0003: Checkpoints, not a scanner

Status: accepted (2026-12-28). All four steps under "Order of work" shipped in 0.5.0. Step 3 covers npm and PyPI, the registries with build provenance; step 4 reads `claude mcp add`, `claude plugin marketplace add` and the MCP config files. A server is judged by the package it runs or the site it is served from, and a plugin marketplace by the same list of publishers as a skills repo. The note about a days-old version is shown on the command line only: handed to the agent it would break rule 5.

## Context

trueorigin started with one question, "is this the official source?", asked once, before an install. The attacks reported in 2026 show where that falls short:

- Fake agent skills copied the names of popular real ones and reached the top of a public skill directory (JFrog's LeaderboardCoup report, December). Several passed the security scanners wired into the listings. The first wave was hosted outside GitHub.
- Worms spread through real packages using stolen maintainer logins (ChainDrop, August), and in one case through a project's own poisoned release pipeline (the May TanStack wave). Those packages were official the whole time.
- Skills and MCP servers that were clean when approved changed afterwards (rug pulls).
- Fake repos posed as skills and MCP servers for coding agents (July and November reports).

Two things stand out. Reading content for bad intent did not stop these, for us or for the scanners: our own rules block 0.4% of a held-out set of malicious skills. And each attack still had to pass through a small number of moments where a plain fact could have caught it.

We also found two places where trueorigin let something through without saying so: a skill from a host it can't read was not checked at all, and in a repo of more than 50 skills only the first 50 were read.

## Decision

trueorigin is a set of checkpoints for what an AI agent brings onto a machine. Each checkpoint asks questions that facts can answer.

| Checkpoint | Question | Facts used |
|---|---|---|
| Before install | Is it the real one? Is it too new to trust? Could all of it be read? | who points at whom, age, signed builds, fingerprints |
| Before use | Is it still exactly what was checked? | the fingerprint of the files on disk |
| During use, unverified things only | Is the agent about to touch something sensitive? | the command about to run |

Rules the product is held to:

1. Judge facts an attacker can't cheaply fake: identity, age, history, exact bytes. Popularity and wording were both faked this year, so neither decides anything.
2. Unknown is never a silent pass. Every result is pass, ask or block. Anything that can't be read or isn't covered is ask or block.
3. No AI in the decision (ADR-0001). The agent can be handed a fixed caution note. What it does with the note is a bonus, never counted as a check.
4. Labels say what was verified and nothing more. "Who made it" and "can it be reviewed" are separate results. NOT OFFICIAL is only ever about identity.
5. Quiet when things are fine. An official source produces no output.
6. Policy is a setting, not code: note, ask, or official only.

A content rule may block only if it states a fact about the file rather than a guess about intent, and blocks none of the official skills. Anything else is a warning.

For skills, the hook's defaults are:

| The skill is | The hook |
|---|---|
| official | passes, no output |
| from an unknown publisher, nothing found | asks the user, and says what was found |
| hidden or harmful content | denies |
| a changed copy, or a false claim | denies, and names the real one |
| not readable (too large, or a host we can't read) | denies, and says how to make it checkable |

Packages keep today's behavior, where "can't confirm" passes with a note. The difference is deliberate: a package has a registry, an age and download history to weigh, and it is code a program calls. A skill has none of those signals, and it is instructions the agent follows with the user's permissions.

## What we won't build

A malware scanner, an AI judge, a sandbox, or a trust score. Other tools do those, and the README keeps pointing to them.

## Order of work

1. Close the silent passes: unreadable hosts, the 50-skill cap, separate labels, ask by default with the three policy levels, and a protected, signed list of official skills.
2. Integrity over time: check a skill when the agent loads it, hand the agent the caution note for unverified skills, and match skills against fingerprints of known-bad ones.
3. Hijacked real packages: warn on a version published in the last few days, and flag a release that breaks from how the project normally publishes. This catches stolen-login publishes. It does not catch a poisoned pipeline, and the docs will say so.
4. Wider coverage: MCP servers and plugins.

## Consequences

- Most community skills will prompt, because the official list is short. Each company added removes prompts, so the prompt rate measures how complete the list is.
- The load-time and during-use checkpoints only exist where the agent has a hook for them. Today that is Claude Code. The hook is told a skill's name, not its folder, so the folder is found the way `scan --skills` finds it. A typed `/skill` goes through a different event than a skill the agent picks itself, and both need covering.
- A skill's one-line description is in the agent's context from session start, before any hook runs. Only the instructions are gated. `scan --skills` covers the rest.
- Progress is measured with an attack replay suite: one test per real attack, recreating its shape and showing which checkpoint stops it. The content benchmarks stay as a record of what the backstop rules catch, not as the headline number.

## Added 2026-12-29: where a change came from

The load check asked the user when an update let a skill reach something new. Replayed on 78 poisoned updates, 9 loaded with only the note, and 6 of those changed nothing but the instructions. Three ways to close that were on the table:

- A list of phrases to look for. Rejected: on held-out data the content rules already block 0.4% of what they weren't written for.
- An AI judging the change. Rejected by ADR-0001, and the text being judged is written to steer an AI.
- Asking about every change. Kept as the `ask` setting, not the default: real skills change about 6.5 times a year and people stop reading prompts that are always fine.

What was built is the question the rest of the tool asks, put to an update: who should have made this? The folder's record keeps the repo its skill was installed from. When its files change, that repo and the repo the index ties the skill to are checked the way an install is, and the fingerprints are compared.

- A listed publisher's repo has the files: official, with nothing said. This also closes the day between a company's release and the nightly index.
- An unlisted repo has them: the publisher's change. Judged by what it adds, as before.
- No repo has them, or none could be asked: the user is asked, whatever the change adds.

What it doesn't do: stop a publisher who poisons their own repo with plain instructions, or say anything about a skill with no repo on record. A copy one version behind its repo is asked about once. The 78-update replay can't score it, because those skills come as folders with no repo.

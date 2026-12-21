# Security

## Reporting

Please don't open a public issue for security problems. Use the "Report a vulnerability" button under the Security tab of this repo. I'll reply within a few days, and we can agree on a disclosure timeline (usually up to 90 days).

Things I especially want to hear about:

- anything that makes a fake package or repo come back `VERIFIED_OFFICIAL` or `LIKELY_OFFICIAL`
- requests to hosts outside the allowlist, token leaks, or any way to get code executed
- output that can spoof the terminal or inject instructions into an agent

## How it's built

- verdicts are rules, no AI reads untrusted content
- only fixed HTTPS API hosts are contacted, checked again on every redirect, with timeouts and size limits
- the GitHub token is only sent to api.github.com
- fetched content is parsed, never executed
- control/ANSI/bidi characters are stripped before printing
- package names read from repos or third-party lists are only used if they're valid names for that registry, so they can't carry instructions or escape codes
- anything the attacker controls (a repo's primary language, its download count) can only make a check faster, never skip one
- if a check that could have found a copy fails (rate limit, outage), weak signals like stars or a verified org don't count, and the answer is "can't confirm"
- no runtime dependencies

## Known limitations

Things trueorigin doesn't catch yet, so you know what you're relying on:

- **Official isn't safe.** If a real maintainer's account or CI is hijacked, the package is still "official". Use a malware scanner too.
- **Repojacking.** If a project renames its GitHub account and someone registers the old name, the registry's repo link points at the attacker. Not detected yet.
- **Patient typosquats.** Downloads can be botted, so a typosquat that inflates its downloads *and* survives more than 180 days without being reported could pass. Star counts can be bought too, which is why stars alone never give a strong answer.
- **Scoped npm names** (`@scope/name`) get no typo check yet.
- **Shell parsing is best effort.** Anything the hook can't read (aliases, `$(...)`, scripts that install things) passes through untouched rather than being blocked.
- **The hook fails open** by default: if trueorigin can't check (offline, rate limited), the command runs, with a note to Claude. Set `TRUEORIGIN_HOOK_STRICT=1` to block instead.
- **The local cache is trusted.** Anyone who can write to your cache folder can change results, but they could also change trueorigin itself.
- **The data sources are trusted:** npm, PyPI, crates.io, RubyGems, Packagist, GitHub, deps.dev and ecosyste.ms.

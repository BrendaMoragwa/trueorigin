# ADR-0006: The index's format is in its file name

Status: accepted (2026-12-30)

## Context

Every installed copy of trueorigin downloads the same file, the signed index of official skills, from one address on the `skill-index` branch. The code knows one format of that file (`INDEX_SCHEMA`) and refuses any other.

The file is rebuilt every night from `main`. So the night the format changes on `main`, the file at that address changes format too, and every copy installed before then stops reading it. Those copies can't confirm a single skill from that moment, and all they can say is that the list didn't load. Nothing tells the person that the fix is to update.

It has happened once on a small scale: a terminal left pointing at a list in the previous format got a prompt for an official skill, and the reason was only in a log line (`schema 2, expected 3`). With one address for all formats, a format change would do the same to every user at once.

## Decision

1. The file is named after its format: `skills-index.v3.signed`. The name is built from `INDEX_SCHEMA` (`INDEX_FILE` in `src/skills/official.ts`), and the nightly build reads it from there, so the code that reads the file and the job that publishes it can't disagree.
2. A new format is a new file. The build stops writing the old one and leaves it on the branch. Releases that read it keep working from the last list in their format.
3. An old file is removed from the branch by hand, about 30 days after its last build. A list that no longer gets new entries shouldn't be relied on for long, and 30 days is time to update.
4. A 404 at the published address means that file was removed. The result then says "this version of trueorigin is too old for the list. Update trueorigin." Every other failure (a timeout, a 500, a bad signature) keeps the old wording and says to try again.
5. The release job won't stage a release whose file isn't published yet. Without that, a tag pushed before the skill index workflow has run on `main` would ship a release that tells everyone to update.
6. Releases 0.5.0 to 0.6.1 ask for `skills-index.signed`, the name from before this, and read format 3. The build writes that name as a second copy for as long as the format is 3, and stops when it moves on.

## What this changes

- Changing the format no longer breaks installed copies the same night. The order is: merge to `main`, let the skill index workflow publish the new file, then tag the release.
- Only a change that old code can't read needs a new number. A new optional field doesn't.
- The signature covers the contents, not the name. A file copied to another format's name still fails the format check after the signature passes.

## Limits

- Between a format change and the removal of the old file, older releases run on a list that is up to 30 days old: no newly listed companies, no newly reported skills. They aren't told. A new version of an official skill is still found, because that comes from the skill's own repo.
- Removing an old file is a manual step. Forgetting it leaves old releases on a frozen list for longer.
- 0.5.0 to 0.6.1 don't have the "update" message. When `skills-index.signed` stops being written and is later removed, they say the list could not be loaded.
- A `TRUEORIGIN_SKILL_INDEX` list is read as before. If it's in another format, the result names the variable and says to unset it.

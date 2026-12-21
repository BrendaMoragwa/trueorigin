# ADR-0001: No AI in the decision path

Status: accepted (2026-12-20)

## Context

We read content that attackers control (package metadata, READMEs, repo files), and coding agents act on what we output.

## Decision

Verdicts come from plain rules over typed facts. No model decides anything. We might use AI later to explain results or suggest alternatives, but not to decide.

## Consequences

- Prompt injection can't change a verdict, and the same input always gives the same result.
- Fast, free, and nothing gets sent to a model provider.
- Every verdict can be explained and unit tested.
- New attack patterns need new rules. The dataset work should help find gaps.

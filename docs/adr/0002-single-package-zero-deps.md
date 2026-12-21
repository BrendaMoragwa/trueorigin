# ADR-0002: Single package, no runtime dependencies

Status: accepted (2026-12-20)

## Context

Eventually there'll be several front ends (CLI, MCP server, agent hooks, GitHub Action), which points to a monorepo. But this is a supply chain security tool, so every dependency we take on is attack surface.

## Decision

- Ship as one npm package for now, with the layers kept separate by folder (`core/` does no I/O, `adapters/` does the network, `cli/` handles the process).
- No runtime dependencies. Built-in `fetch`, `node:test` and `util.parseArgs` cover what we need.
- Split into workspace packages once the MCP server needs the core on its own.

## Consequences

- `npx trueorigin` works right away and no third-party code runs on install.
- Small attack surface, easy to audit.
- Until the split, the layer boundaries are by convention only. `core/` must not import from `adapters/`.

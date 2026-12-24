<!-- about:start -->
# Agent Workflows

Effective OpenCode agent workflows: research, review, observability, briefings, podcasts, writing.

[![CI](https://github.com/jkrumm/agent-workflows/actions/workflows/ci.yml/badge.svg)](https://github.com/jkrumm/agent-workflows/actions/workflows/ci.yml) [![Scan](https://github.com/jkrumm/agent-workflows/actions/workflows/security.yml/badge.svg)](https://github.com/jkrumm/agent-workflows/actions/workflows/security.yml)

[GitHub](https://github.com/jkrumm/agent-workflows)
<!-- about:end -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/pictures/overview-1.dark.svg">
  <img src="docs/pictures/overview-1.light.svg" alt="A caller's single agw command starts a workflow on the host, which journals every step, while each model call reaches model providers through the gateway, the only part holding their keys.">
</picture>

A platform where repeated AI-agent jobs run as typed, versioned, evaluated workflows behind one generated CLI, used by Claude Code, chat agents and cron.

About three dozen workflows cover research, diagrams, podcasts and images, all sharing one middleware for the run journal, OpenTelemetry, cost and scoring.

This is a personal tool, built and deployed on one always-on Mac; you cannot install it.

Agents: `agw schema --index` lists the commands; [`AGENTS.md`](AGENTS.md) holds the working rules.

## What is here

- [`docs/concept.md`](docs/concept.md): the design and its version history.
- [`docs/gateway.md`](docs/gateway.md): the gateway for every model call, holding the provider keys.
- [`docs/audio-door.md`](docs/audio-door.md): speech, transcription and live-session routes.
- [`AGENTS.md`](AGENTS.md): how to check, deploy and verify a change.
- [`packages/host/src/workflows`](packages/host/src/workflows): the workflows, one directory each.

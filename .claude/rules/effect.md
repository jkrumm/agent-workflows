---
paths:
  - "packages/audio/src/run/**"
  - ".oxlintrc.effect.json"
---

# Effect in the audio step runner

Effect is for the audio code that waits on something that can fail and has to be cut: the ffmpeg and ffprobe processes and the Replicate poll. Their fixes were cancellations, timeouts and leaks, which scopes and finalizers hold by structure.

## The rule

- `effect` and `@effect/*` are imported in `packages/audio/src/run` only (the agents' tool plugins declare Effect schemas for OpenCode, and `packages/host/test/agent-plugins.test.ts` decodes them). Nothing from `effect/unstable/*`.
- The OpenTelemetry bridge (`@effect/opentelemetry`, `basalt-server/effect/tracing`) is tagged unstable: only `src/run/telemetry.ts` imports it. It builds basalt-server's `providerTracingLayer` on the process's own tracer provider; a program takes its span with `traced`, under the step the caller named with `inStep`. A workflow whose steps run ffmpeg or the poll wraps its context with `stepsTraced`.
- `src/run/index.ts` is the port: plain TypeScript, promises and an `AbortSignal`. The lanes, the door, the workflows and every test double see only that; the adapter runs one `Effect.runPromise(program, { signal })` behind it.
- `effect` is pinned exactly in `packages/audio/package.json`. It is version 4: read the installed package's types before writing a call, since models trained on 3.x mix the two APIs.
- A failure the caller can act on is a tagged error of `src/run/errors.ts` in the error channel; a bug is a defect. No hand-rolled retry loop: use `Schedule`.
- Behaviour stays what the characterization tests say (`src/media/audio.test.ts`, `src/speech/replicate.test.ts`, "cut paths"): a rewrite passes them unchanged.
- `packages/runtime` and `packages/capabilities` take no Effect.

## The check

```bash
bunx --no-install effect-tsgo oxlint --type-aware -c .oxlintrc.effect.json --deny-warnings packages/audio/src/run
```

`make static` runs it. `effect-tsgo oxlint` runs the repo's own `oxlint` and `oxlint-tsgolint` with Effect's rules patched in (`@effect/tsgo`, recommended preset); stock oxlint cannot load them. Those versions are one set in `basalt-server`'s `effect-tools.json`: `@effect/tsgo` moves only to a release whose README lists them as supported, and a newer pin than it supports is basalt-server's to settle, never lowered here.

`packages/audio/test/effect-boundary.test.ts` refuses a misplaced or unstable import, and requires the lint to refuse the floating Effect in `test/fixtures/effect/`.

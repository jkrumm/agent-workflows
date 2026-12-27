# @agent-workflows/testing

The fakes that more than one package's tests use, and the `bun test` preload. Private; every package lists it as a `devDependency` only, and no production `src/` imports it. It depends on the packages whose types it fakes (`capabilities`, `middleware`, `runtime`), so the workspace has dev-only cycles; bun and `tsc` resolve them because nothing here runs at import time.

| Subpath | What |
|-|-|
| `/gateway` | `startFakeGateway`: one fake gateway on a real socket for the chat, Messages, decision, speech, transcription, Gemini and Replicate paths (`attempt` is 0 on a route's first request; `on` restarts it), with the response builders (`sse`, `chatStream`, `messageResponse`, `geminiAudio`, `prepAnswer`, ...) |
| `/transports` | `fakeTransports`: in-memory `ChatPort` / `DecisionPort` with scripted replies |
| `/image-server` | `startFakeImageServer` and the `pngFixture` / `webpFixture` bytes |
| `/agent-host` | `FakeAgentHost`, `FakeSession`: the runtime's agent host driven by a script |
| `/opencode`, `/opencode-bin` | the fake OpenCode server, and the same as a spawnable `opencode` stand-in |
| `/pg` | the Postgres test support every database-backed suite shares: `PG_URL`, `freshSchema`, `testRuntime`, `inspector`, `captureLogger`, `silentLogger`, and `until` again |
| `/until` | `until(check, label, timeoutMs)`: polls until `check` is truthy, by default until just before the test timeout; needs no Postgres |
| `/platform` | `FakeUsage`, `testPlatform` (needs `AGW_TEST_PG_URL`) |
| `/tmp` | `tempDir(prefix)`: a directory under `TMPDIR` that the preload removes when the test file ends. Use it rather than a bare `mkdtempSync` |
| `/usage-migrations` | `usageMigrations`: the vendored copy of usage-tracker's migrations (`fixtures/usage-migrations`), and why the suites that apply it skip (or fail, under `make usage`). `make usage` also checks the copy against the sibling checkout's `origin/master`; `bun packages/testing/src/usage-migrations.ts` copies it again |

`src/preload.ts` (bunfig `[test] preload`) gives every file the default test timeout, 30 s (a hang guard, not a budget; a test's own timeout wins; `src/per-file-timeout.ts` applies it, also without `--isolate`), and removes the `tempDir` directories after each file.

## Stays in its package

Fakes only one package's tests use, or that sit on a package's unexported internals, stay next to them:

- `audio/test/support.ts` (`testDeps`, `testConfig`, `fakeMedia`, `recordingUsage`, clock and log): typed on the audio lanes' ports.
- `audio` podcast fakes (`fakeRoom`, `fakeBrain`, `fakeResearch`, `fakeHistory`) and `fakeAudiobookshelf`.
- `gateway/test/support.ts`, `limits/test/support.ts`, `host/test/support.ts`, `cli/test/fake-host.ts`, and the remainder of `middleware/test/support.ts`.

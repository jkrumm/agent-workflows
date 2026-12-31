# @agent-workflows/audio

The TTS and STT lanes of audio-gateway, ported as a library, and the two OpenAI-compatible door handlers Hermes
reaches them through (concept §8, §10). The audio process mounts the handlers and wires the usage port to its run
record; the podcast's production stage calls the synth functions in-process. No HTTP server, no boot, no workflow
here. Behaviour is legacy's (audio-gateway `568c281`); the decisions that differ are listed below with their reason.

## The door

The live-session routes (`/v1/live/sessions`, GPT-Live) are not a lane of these handlers: `src/live/`, documented in `docs/audio-door.md`.

```ts
import { audioConfig, createSpeechHandler, createTranscriptionsHandler } from '@agent-workflows/audio'

const deps = { config: audioConfig(process.env), usage: { record: (event) => runs.book(event) } }
const speech = createSpeechHandler(deps) // POST …/audio/speech
const transcriptions = createTranscriptionsHandler(deps) // POST …/audio/transcriptions
```

Each handler is `(req: Request) => Promise<Response>`, OpenAI-compatible request and response exactly as legacy:
status codes, `{ error: { message, type } }` bodies (`invalid_request_error` 400/413, `proxy_error` 500/502,
`upstream_error` for an empty-bodied upstream 5xx), `X-Audio-Title` (URI-encoded), `content-type` per format. Auth,
routing by path, `/health` and `/models` are the process's.

`AudioDeps`:

| Field | Meaning |
|-|-|
| `config` | `audioConfig(env)`: the gateway from `AGW_GATEWAY_URL` (an http(s) origin) and `AGW_API_SECRET`; the Anthropic, OpenAI, Gemini and Replicate bases derive from the origin; `STT_PROMPT` and `STT_CONTEXT_BIAS`, the two tuning knobs read from the environment, the rest being `AUDIO_TUNING_DEFAULTS` |
| `usage` | the usage port: `record(event)`, may be async or throw; never awaited, failures logged |
| `clock?` | `{ now, sleep }`; tests pass an instant one |
| `fetch?` | the upstream transport |
| `media?` | the ffmpeg/ffprobe boundary (`MediaPort`); default spawns the host binaries |
| `routes?` | the calling run's arm patch (`arm.routes`), applied once when a scope is built: an in-process scope of an armed run (the podcast's production stage) resolves its routes with it; a door request has none (the table) |
| `env?` | where the podcast's production stage reads its configuration (`PODCAST_*`, `ABS_*`); default `process.env` |
| `log?` | `{ info, warn, error }(message, fields)`; default JSON lines on the console |
| `requestId?(req)` | the id stamped on every event of one request; default a UUID |
| `caller?(req)` | the caller when `x-audio-source` is absent (e.g. a mapped bearer token); default `unknown` |
| `attribution?(req)` | the run step the request's model calls are for (`Attribution` of the runtime); sent to the gateway as `x-agw-*` headers. Default none |

### Usage port

`record` gets two kinds of event, both carrying `requestId`, `caller`, `routeId`, `model`, `status`, `latencyMs`,
`units` (`tokens` / `characters` / `audio-seconds`), `quantity`, `costUsd`, `costSource`
(`rate` / `provider` / `not-billed` / `unknown`), `priceVerified` and `errorText`:

- `kind: 'call'`: once per billed upstream call, failed attempts included, right after the call (endpoint `speech`,
  `speech-prep`, `speech-summary` or `transcriptions`; plus tokens, audio seconds, characters, bytes).
- `kind: 'request'`: once per door request when its response is decided; for a pcm stream, when the body ended or
  aborted. Costs are the sum of the request's calls; `unpricedCalls` counts calls without a price (the summary is then
  `unknown`, never an undercount). Also mode, lane, chunks, language, voice, title, audio seconds, bytes, retries.

The first audio byte never waits on the port: events are fire-and-forget, and a streamed chunk's event is recorded
when that chunk ends.

## Lanes

- **Gemini** (wire `iu-gemini`): the chat model is one raw `generateContent` call (deterministic cleanup, allowlisted
  inline tags kept, a caller `delivery` or string `style` from the shared vocabulary, anything else a 400); prep
  models (the routes flagged `prep` among the scope's routes, `AudioScope.prepModels`) run the prep LLM first (per-chunk `delivery`,
  tag band, title). `response_format: pcm` streams `streamGenerateContent?alt=sse`: sample-aligned passthrough, the
  400 ms join, billed from duration × 25 tokens/s. The contract: a failure before the first byte is a normal HTTP
  error, one after it errors the body (a transfer error, never a clean EOF). Request shapes and traps: modelpick
  `docs/gemini-tts.md`.
- **Replicate / ElevenLabs** (wire `iu-replicate`): create, poll, fetch the `replicate.delivery` MP3 (no other host);
  a prediction is created once: a poll timeout (two 60 s windows) or poll error cancels it, a failed delivery is re-fetched, a 4xx is never retried;
  prep only for prep models or `summarize`; whole-file requests with long text on a prep-off model get the spoken
  summary (`ttsAutoSummarizeMinChars`); `previous_text`/`next_text` only where the route allows continuity.
- **Transcriptions** (wire `iu-openai`, `/audio/transcriptions`): an upload over the byte or duration limit is compressed to 16 kHz mono mp3
  and, if still too big or too long, sliced at silence-snapped cuts (`-t` always passed) and transcribed
  `sttChunkConcurrency` (4) wide; a part that hits a 404/5xx retries alone on its route's `fallback` (voxtral →
  `audio.stt.openai` → `audio.stt.openai-legacy`, i.e. the OpenAI transcribe model, then Whisper). verbose_json/srt/vtt
  are synthesized for json-only models and every joined transcript; Whisper's own rich formats pass through raw. An echoed `STT_PROMPT` is stripped.
  Voxtral gets each name of `STT_CONTEXT_BIAS` (comma separated) as its own `context_bias` field, then the diary's
  people, at most 100 in all, unless the client sends one; the OpenAI fallback gets none. The people are the titles of
  the vault's person files (`AGW_BRAIN_DIR`, `Areas/Personen`), the ones `Areas/Tagebuch` linked last first, read by the
  audio process at start and at most once an hour (`src/transcriptions/diary-names.ts`). Names reach no log: an error
  body that quotes one is recorded with `[name]`.
  A Voxtral request has a deadline, `sttDeadlineMinSeconds` (120) or a tenth of the audio's length, whichever is
  more: past it the call reads as a 504 of unknown cost, so the retry and the fallback run.

Limits on `/v1/audio/speech`: `input` over `ttsMaxInputChars` (4096) is a 400 unless the request is summarized, a body over 1 MiB a 413.
`/v1/audio/transcriptions` holds at most `sttMaxConcurrentRequests` (2) uploads in memory at once; the rest queue.

## For the podcast's production stage

```ts
const scope = createAudioScope(deps, { requestId: runId, caller: 'podcast', attribution: step.attribution, signal: step.signal })
await synthMultiSpeaker(scope, { routeId: 'audio.tts.gemini-flash', voices, parts }) // { pcm, sampleRate }
await synthReplicateChunk(scope, { routeId: 'audio.tts.elevenlabs-v3', text, voice, languageCode, stability, style, similarityBoost, previousText?, nextText?, speed? })
```

Each call is priced and recorded on `scope` like a door call; `ReplicateSynthError` marks an ElevenLabs failure.

## The gateway

Every upstream call goes to the local inference gateway (`docs/gateway.md`), never to IU: `audioTransports(env)` reads
`AGW_GATEWAY_URL` (an origin with no path, required) and `AGW_API_SECRET` (required, the gateway's caller `agw`) and
derives `<origin>/anthropic`, `/openai/v1`, `/gemini/v1beta` and `/replicate/v1`. A message names the variable, never a
value. `IU_API_KEY` and `IU_BASE_URL` are gone with no fallback. The rules and the headers are
`gatewayBases` and `gatewayHeaders` of `packages/capabilities`; it has no Gemini base, so `config.ts` derives that one.

| Call | Headers |
|-|-|
| Gemini TTS (unary, streamed), Replicate prediction create and poll, `/audio/transcriptions` | `authorization: Bearer <secret>`, the attribution, `x-agw-usage: caller` |
| Text calls: the prep and summary LLMs, the podcast's writers and tool rounds | `authorization: Bearer <secret>`, the attribution; the gateway writes their usage rows |
| The ElevenLabs delivery fetch (`replicate.delivery`) | none: it never touches the gateway |

`x-agw-usage: caller` marks the calls priced per minute, per character or per image: agw writes their row, from the run
record, as before. The gateway honours it only for caller `agw` on `/openai/v1/images/`, `/openai/v1/audio/`,
`/gemini/v1beta/` and `/replicate/v1/`, so no text call sends it. The attribution (`gatewayHeaders`: session = the root
run, run, workflow, step, purpose, project, workspace, `traceparent`, plus the optional `x-agw-route` and `x-agw-effort` of a text call: the route id and its effort, which the gateway stores on the usage row) comes from the step that makes the call: the door's
own run (`door.speech` / `door.transcriptions`, step `request`, a root run), the synth unit step, the cover step, the
podcast step through `Llm`.

The fake gateway (`startFakeGateway`, env `AGW_GATEWAY_URL` / `AGW_API_SECRET`) lives in `@agent-workflows/testing/gateway`: a real socket
that answers the four path families and records every request with its headers. `test/support.ts` keeps what is built on the lanes' own
ports (`testDeps`, `testConfig`, `fakeMedia`, `recordingUsage`, the instant clock) and is used by this package's tests only.

**Text calls dispatch on the route's wire.** `callPrepLlm` (the prep and summary LLMs) speaks `iu-openai` (chat
completions) or `anthropic` (Messages: adaptive thinking with the route's effort, `x-agw-fallback: none`). The seats
put `audio.tts.prep` on the `anthropic` wire; with no credit left the gateway answers 402, and the call moves once to the
route's `fallback` (the table's, overrides applied), priced at the fallback's rate, the failed attempt recorded as
`not-billed`. The same rule serves a balance 503 on `iu-openai`. Podcast's `iuModelPort.chat` does the same per
`ChatCall.wire`; its tool rounds (`Llm.round`) speak only the OpenAI dialects and fail loudly on a route of another wire.

## Routes and prices

The routes are a group of the route table, `packages/routes/src/table/audio.ts`: one per model the door accepts, plus
the prep (`audio.tts.prep`, effort `low`) and summary (`audio.tts.summary`) LLMs, with wire (`iu-gemini`,
`iu-replicate`, `iu-openai`, and `anthropic` for a text route), model and price: a token `rate` (Gemini TTS, prep, summary), or a `price` from
`packages/routes/src/price.ts` (ElevenLabs per 1k characters, STT per minute as `second` units with `per: 60`, the 4o
transcribe models as `audio-tokens`). An eval run's arm patches any of it (routes README §Arms). `src/routes.ts` adds, keyed by route id and
naming no model or price, what only the lanes read (lane, prep, continuity, STT fallback chain, envelope synthesis,
`context_bias`) and `priceVerified`, the one stamp the table has no field for. `priceCall` (`src/usage.ts`) feeds each
call's measure to the table's pricing. STT route ids name the provider, not the model (`audio.stt.openai`, ...): the
routes guard matches model ids as tokens.

## Decisions (differences from legacy, with the reason)

- **Model choice is the route table's.** A requested model is honoured only when a route serves it on the lane's wire;
  anything else lands on the default route. Legacy also accepted any `/gemini.*tts/` id and any Replicate `owner/name`
  id. Evidence that the table covers what callers send: audio-gateway's VPS usage ledger, 2026-09-29 to 2026-10-29,
  holds exactly the TTS models `gemini-3.8-flash-lite-tts`, `gemini-3.8-flash-tts`, `elevenlabs/flash-v2.5`,
  `elevenlabs/v3`, and the STT models voxtral-mini, gpt-transcribe, gpt-4o-transcribe and whisper, all routes here;
  the one other id, `gemini-3.1-flash-tts-preview` (shut down 2026-11-17), came only from `verify` callers and now
  lands on the default. Argo sends no model. The door never reaches an unpriced model.
- **`TTS_MODEL`, `STT_MODEL`, `TTS_PREP_MODEL`, `TTS_SUMMARY_MODEL` and `TTS_PREP_EFFORT` are gone, not carried over.**
  The default TTS and STT models (`AUDIO_DEFAULT_ROUTES`), the prep and summary models and the prep effort are route
  entries; changing one is a route override.
- **No passthrough lane.** Legacy's IU `/audio/speech` proxy was reachable only when `TTS_MODEL` named a non-Gemini,
  non-Replicate model; no caller does, so the lane and its code are gone.
- **Billed means recorded, failure or not.** A failed upstream call is `not-billed` at 0, except a
  call cut off before anything could be measured, answered or not (`unknown`, counted unpriced), and a
  Replicate create that may have reached the vendor (a dropped connection, the gateway's own 502/504 cut, an unreadable
  2xx answer): its cost is `unknown` and it is never sent again. A call the provider billed is
  recorded with its quantity even when we fail after it: an ElevenLabs prediction that succeeded is billed by its
  characters when the delivery fetch or decode fails; a 2xx STT reply we cannot read is recorded (priced from the
  duration we measured, else `unknown`) and answered 502, never retried on the fallback; a 2xx Gemini reply without
  audio records its `usageMetadata`; a streamed chunk cut off after audio arrived is billed for what it delivered, and
  each streamed call carries its prompt tokens. A probed duration of 0 is a failed probe, never a free call.
- **A client that leaves a pcm stream aborts the upstream read**, so Gemini stops generating.
- **The ElevenLabs delivery fetch** refuses redirects (the `replicate.delivery` allowlist cannot be left), has a 2-minute
  hang guard and a 50 MiB cap; the prediction id is URL-encoded.
- **The usage door prices as before.** Run-record costs come from the same events with the same rates; the gateway's
  rows for text calls are the gateway's, and nothing here changes what a run record says.
- **The prep LLM's own `usage.cost` wins** over the rate when IU sends one (the platform rule in `packages/routes`).
- **A sliced part without a duration in its reply is priced from its cut length**, where legacy left it unpriced.
- **No spans in the lanes.** Legacy's OTel spans become the run record the process books from the usage port; only the
  step runner's two waits (`audio.ffmpeg`, `audio.replicate.poll`, `src/run/telemetry.ts`) are spans of their own,
  under the step's span.

## Token effect / cache effect

Prep and summary are single text calls with a fixed system prompt and the input as the user turn. On the `anthropic`
wire the system prompt is sent as a `cache_control: ephemeral` block; the `iu-openai` fallback sends none (GPT-5.6 and later
cache only at a breakpoint, and the system prompt alone is under the 1,024-token minimum). The summary prompt is under the cacheable minimum.
TTS and STT calls are not token-cached. Streamed Gemini usage is wrong upstream (1 token), so streamed audio is billed
from its duration.

## Voice library

Reference clips of the people whose voices the meeting flow names, kept by the audio process below its state dir
(`AGW_AUDIO_STATE_DIR`, default `~/.local/state/agent-workflows-audio`). The clips are voice samples of colleagues who
agreed on the condition that they stay on the mini: the library is private by construction, never in git, a vault, a log
or a run record, and the OpenCode sandbox denies the folder to agent shells.

```text
<stateDir>/voices/            mode 0700
  index.json                  {"version":1,"people":{"<Name>":{clips,addedAt,matches,lastMatch,recent}}}
  <lower-cased name>/         mode 0700, one per person
    clip-<n>.wav              16 kHz mono WAV, mode 0600; at most 5 per person, a sixth deletes the oldest
```

Every write goes through a temp file and a rename. A name is a letter, then up to 39 letters, digits, `_` or `-`, unique
ignoring case, and never `speaker_<n>` (the label of an unknown voice). `selectReferences` sends up to
8 people for a transcription call, ordered by their matches in the last 30 days (`recent`), then the later `lastMatch`,
then the name. A person's reference is their 3 newest clips joined into one WAV, newest first, cut at 15 s: Voxtral's
documented reference length is 3 to 15 s per clip, and it takes one audio per name. `recordMatches` keeps those counters.

| Command | Does |
|-|-|
| `agw audio voices list` | `{people: [{name, clips, seconds, matches, lastMatch}]}`; `seconds` is the total of the stored clips; no clip path or byte |
| `agw audio voices add <name> --from <audio> --at <s> [--len 12]` | cuts `len` s (1 to 30) at `at` and adds the clip |
| `agw audio voices name <meeting> <speaker> <name>` | `meeting` is the JSON file `agw audio meeting` prints; cuts `min(20, run length)` s from the start of the speaker's longest clean run (at least 10 s, gaps under 0.8 s, no one else speaking over it) |
| `agw audio voices forget <name>` | deletes the person's folder and index entry |

Clips are never exported, synced or backed up. They leave the mini only as `speaker_references` in the meeting flow's
transcription call (below), which is the one caller of `selectReferences`, and of `recordMatches`. A clip the person still
holds is not stored twice, so a step run again after a crash adds nothing. One library instance per state dir serves
every workflow, so the voices verbs and a meeting run queue their index writes behind the same lock.

## Meeting transcription

`agw audio meeting --mic <path> --app <path> [--owner <name>] [--people a,b] [--exclude a,b]` turns a meeting recorded as two tracks (the owner's
microphone, the call app's audio) into named speaker turns. The door's transcription path cannot serve it: it answers
`{text}` only and cuts every upload into 240 s parts, and diarization cannot span parts. The workflow therefore calls the
door's dispatch helpers itself, on `audio.stt.voxtral-small` (priced per minute), with four journaled steps, so a resumed
run never pays a finished track twice (a track that failed midway is sent again from its first chunk):

1. `mic`: the microphone track, not diarized; every segment carries the owner's label (`--owner`, else
   `MEETING_OWNER_NAME` of the process env, else `Me`).
2. `app`: the attendee track, `diarize=true` with up to 8 references from the voice library, each joining up to 3 clips cut at 15 s (`speaker_references`,
   a JSON object of name to base64 WAV; most meetings matched in the last 30 days first). The same clips go on every chunk. `--people` (comma-separated, any case) keeps only the clips of those enrolled people, so an enrolled person who was not in the meeting cannot claim someone else's speech; a name not enrolled is not sent and is listed in `unenrolled`. `--exclude` never sends the named people, with or without `--people`. Without either flag the clips are the ones above. The lists are part of the run's input: a different list is a different run.
3. `matches`: counts a match for each enrolled name heard in the app track.
4. `record`: one `meeting.record` call (route `cheap.summarize`) writes `record` from the turns. Best effort: a failed
   call leaves `record` null and the run done. The model writes no figure; speaking time is code.

Each track is compressed to 32 kbps mono. The app track is sent whole when it is up to 55 minutes (Voxtral v3 takes 60
per request), the microphone track in chunks of at most 10 minutes: nothing in it has to span a request, and long, mostly
silent audio sent as one made the model loop and the upstream time out. A track over its limit is cut into equal shares at
the silence nearest each mark. Chunks and retries run one request at a time. Every HTTP call
is one priced usage event, a failed one included, and each failed call is also a `usage.records` row of its own with
`outcome` `error` (middleware README §Usage outbox). A chunk is retried once on a network error, 429, 404, 5xx or a
looping reply (below); any other failure, or the second one, sends that chunk to the OpenAI route (`audio.stt.openai`,
through the door's part splitting), which gives one segment per 240 s part: `Unknown` on the app track, the owner on the mic track. Such a segment is not joined to its neighbour within a track, so another speaker's words inside one part keep the parts' turns apart. A chunk whose bytes
plus references exceed the upload limit goes straight there. A chunk that fails there too fails the step.

**Looping replies.** Voxtral can fall into repeating one word for the rest of a request, with times past the end of the
audio (seen on a microphone track: 1900 one-word segments, the speech under them lost). A reply with 20 or more segments
of the same words in a row is billed, recorded as failed and sent once more. When the second try is no better, the
fullest looping reply is used with each such run cut to its first segment, rather than the fallback's one block of text.
In every reply a segment starting after the chunk's end is dropped.

Speaker labels on the app track: an enrolled name is kept; each distinct (chunk, `speaker_<n>`) pair becomes
`Speaker <k>`, counted from 1 across the meeting. Anonymous ids restart in every chunk, so they are never merged across
chunks: a long meeting can show one voice as several `Speaker <k>`.

An enrolled name counts only when it is heard for at least 3 s in the whole meeting. Below that, its segments take the
speaker of the nearest earlier segment of the app track, or a new `Speaker <k>` when there is none, and it is no match.

Turns: first, on each track, consecutive segments of one speaker less than 1 s apart become one. Then all segments of both
tracks are sorted by start (ties by end, then the mic first). A segment joins the open turn when it has the same speaker,
starts at most 10 s after the turn's end and no other speaker's segment intersects the span from the turn's start to the
segment's end. Last, a turn under 1.5 s with the same other speaker before and after it, each at most 3 s away, is folded
into that speaker's turn as `(<speaker>: <text>)`; no word is dropped. The two tracks are not aligned or de-echoed: a voice that leaks from the app audio into
the microphone appears on both.

```text
{turns: [{speaker, start, end, text}],                 seconds from the start of the recording, 2 decimals
 unenrolled: [string]                                  names of --people that are not enrolled: not sent
 record: {title?, summary, decisions: [string], actions: [{text, owner}]} | null,   owner = a speaker label or null
 speakers: [{speaker, seconds}],                       summed segment seconds, longest first
 chunks: [{track, index, start, end, attempts, fallback, segments}],   attempts = Voxtral requests; segments = a count
 appTrack: {path, segments: [{speaker, start, end}]},  what `agw audio voices name` cuts a clip from
 costUsd}                                              null when any call was unpriced
```

Limits: Voxtral small and the OpenAI fallback only; no parallel chunk requests; no echo removal between the tracks; the
tracks are read from absolute paths on the mini.

## Eval

The speech and transcriptions suites were run against both arms and scored per
`docs/research/2026-10-29-wave8-ports.md` §speech and §transcriptions; the comparison script is deleted with
audio-gateway (Wave 11). N's cost is read from the run record named by
the response header `agw-run-id`, so the process must send it on both door routes.

`speech-roundtrip` (`src/workflows/speech-roundtrip/`) is the eval-only workflow that scores the door's two lanes: it speaks a
known sentence on a TTS route and transcribes the audio on an STT route, and its scorer reports the word error rate and
the pace. Internal: not on the door, no HTTP route, no CLI command (host README, `packages/host/src/workflows/eval/README.md` §Media suites).

## Process

The audio pipeline runs in a platform process of its own beside the host (concept §8): `src/main.ts`, LaunchAgent
`com.jkrumm.agent-workflows-audio`, `127.0.0.1:7792` (`AGW_AUDIO_PORT`), started by `scripts/launch.sh audio` from the
same release as the host (deploy and rollback: `packages/host/README.md` §Deploy).

It boots through the host's `bootProcess` (`packages/host/src/boot.ts`), the code the host itself boots with, from a
`ProcessDefinition` (`src/process/index.ts`): the same journal and platform middleware (run record, fingerprint,
telemetry as `service.name` `agw-audio`, the usage outbox), the runaway cap and the wallet gate, the same bearer
(`AGW_API_SECRET`) on the API, the same OpenAPI with `x-cli`, `/health` with the version. What differs:

| | host | audio |
|-|-|-|
| Workflows | `packages/host/src/workflows/*/module.ts` | `src/workflows/*/module.ts` (`discoverWorkflowModules`) plus the three door workflows (`door.speech`, `door.transcriptions`, `door.live`); module deps add `journal` (read pool, schema) and `audio` (the door's config, media port and env, which `podcast.produce` synthesizes on) |
| Capabilities over HTTP | yes (`agw llm title …`) | no: the CLI refuses a command two processes declare; workflows still call every capability in-process |
| State dir (tool gate, OpenCode) | `~/.local/state/agent-workflows` | `~/.local/state/agent-workflows-audio` (`AGW_AUDIO_STATE_DIR`): two tool gates never share one `gate.json` |
| OpenCode agent host | lazy | lazy: none of its workflows has an agent step, so `opencode` is never spawned |
| Jobs | retrospective, eval and drift, friction | none |

`agw` reaches it through `AGW_PROCESSES=audio=http://127.0.0.1:7792` in `~/.config/agw/env` (written by `make deploy`;
`packages/cli/README.md` §Platform processes).

### `agw audio ping`

`src/workflows/ping/`: one code step, no model, no cost. `make verify` runs it to prove the process records a run end to
end through `agw`.

### Two processes, one journal

Recovery, leases, post-hook redelivery and drift sampling only ever touch runs of the workflows a runtime was given
(`Journal.claimable`, `postHooksPending`, `driftCandidates` filter by them), so no runtime change was needed.
`packages/runtime/test/processes.test.ts` proves it with two runtimes on one schema and disjoint workflow sets: with
one process down, its running run (mid-step), its pending run and its run with an undelivered post hook are left
exactly as they were by the other one's recovery passes (no claim, no drive, no hook), and the restarted process
finishes all three. The usage outbox claims its rows (`for update skip locked`, a claim token), so processes flushing one
journal post each row once (middleware `outbox.test.ts`, two flushers racing). The friction job and the retrospective
run in the host only, and so does the delivery of post hooks for runs of a workflow no process serves
(`redeliverUnserved`): its friction hook would start an OpenCode server here and look for the sessions in audio's state dir.

### Env

`.env.tpl` is shared by both processes (each fail-closed on all of it). The audio process reads `AGW_GATEWAY_URL` and
`AGW_API_SECRET` (the lanes derive every wire's base from the origin; §The gateway), `STT_PROMPT` and `STT_CONTEXT_BIAS` (plain values) and `ABS_URL` / `ABS_API_KEY` (Audiobookshelf, the podcast's publish stage).

## The door on the process

`POST /v1/audio/speech` and `POST /v1/audio/transcriptions`, and the same paths without `/v1` (OpenAI clients with
either base form). Exactly these: audio-gateway matched any suffix, but the door is served ahead of the API, so an
unanchored match would take over a workflow path such as `/workflows/audio/speech`. The handlers are
`createSpeechHandler(deps)` and `createTranscriptionsHandler(deps)` of `src/door/`; the process builds one per request
(`src/process/door.ts`) with the request's usage port, id and caller passed in explicitly. `GET /v1/models` is not served:
Hermes' stock OpenAI TTS and STT clients never call it.

### Caller auth

The process binds 127.0.0.1, so a caller is a process on this machine. It presents `Authorization: Bearer <token>`
from the caller-token file `~/.agent-workflows/data/door-tokens` (`AGW_DOOR_CALLERS_FILE`), **shared with the host's image
door** (`packages/host/README.md` §Image door; the MacBook studio app is the caller `studio`): one file, one parser
(`packages/host/src/door-tokens.ts`) and one rotation procedure, each process
reading it once at start. `name=token` lines, a regular
file of the user at mode 0600, names `[a-z][a-z0-9-]*`, tokens at least 32 characters and distinct. `make deploy`
creates it with a `hermes` and a `studio` token if it is missing, adds a `studio` line to an existing file that has none, and never rewrites another line. The platform's API secret is
accepted too, as the caller `agw` (`make verify`, the eval harness): it already grants the whole API. A missing,
wider-mode or malformed file refuses the start, naming the file and the line, never a token. Every known bearer is
compared hashed and in constant time (`bearerCaller`, the host's own `auth.ts`). `make deploy` checks the file
with the same parser before it stops anything, so a bad file refuses the deploy instead of rolling it back. Rotation: edit the file, restart both LaunchAgents (the audio process and the host).

Decision: a local token file, not a 1Password item. A new ref before its item exists breaks every reseal of the
headless cache, and a token that only grants a loopback port on this machine gains nothing from a vault.

Without a valid bearer: 401 `{"error":{"message":"unauthorized","type":"invalid_request_error"}}`, audio-gateway's
answer, with `WWW-Authenticate: Bearer`. While the runtime is not open: 503 `proxy_error`.

### One run per request

Every door request is a run of its own, `door.speech` or `door.transcriptions` (a live session is the exception: one `door.live` run per session, from its create until it ends, `docs/audio-door.md`) (concept N6, the pattern of the host's
`capability-runs.ts`), purpose from `x-agw-purpose` (default `prod`), `traceparent` honoured, `Idempotency-Key` ignored
(it would fold two real requests into one record). Its input is the authenticated caller (the token's name), the
`x-audio-source` label when sent, the path and the request id; its output the status, route, served and requested
model, cost (only when every call is priced) and the call count. The step's usage is one `addUsage` per billed
upstream call, failed attempts at 0, so the run record carries the cost like any run.

The run observes, it never gates:

- Its id is chosen by the door before the handler runs (a UUIDv7, `StartOptions.runId`) and is also the request id
  every usage event carries; `agw-run-id` goes out with the response at once, the 500 path included. The run is
  started in the background: no response, and no first byte, waits on the journal.
- The handler's events land in an in-memory sink under that id; an event under any other id is dropped (logged),
  never put on this run. The record lasts as long as the handler's work: until its promise settled and its body
  ended, failed or was cancelled, then up to 2 s more for a `request` summary not yet in (a pcm stream records it as
  its body ends). At the latest one hour after the request arrived it ends anyway. The output's `ended` says why:
  `done`, `client-gone` (the client had gone away) or `bound`.
- **Probe runs.** A request with `x-agw-purpose: verify` that the door answers 4xx (`make verify` sends a bad body on
  purpose and expects the 400) is journaled `done` with `output.probe: true`, status and error text included, so a
  failure rate over `agw.runs` counts real failures only. A verify request answered 5xx, and any 4xx of another purpose,
  still fails the run.
- The client going away does not end the record: it aborts the handler's upstream calls (every handler gets a
  `fetch` bound to `request.signal`), and a call billed on the way out is still recorded. A call cut off before anything
  could be measured (no answer yet, a pcm stream before its first audio, a whole-file body still being read) records no
  event of its own, except an ElevenLabs call, whose row reads `not-billed`; the summary counts it unpriced, so the output's `costUsd` is `null`, never 0. The record then
  reports it once, with no tokens and no cost: the run's cost is `null`, or a lower bound marked by `unpriced_calls`
  when a preparing call was priced.
- A handler that cannot even be built is answered like one that threw: 500 `proxy_error`, with `agw-run-id`, and
  its record closes at once.
- A start that fails (a bad purpose header, the journal down) is logged as `door request not recorded` with the run
  id; the request is answered as if nothing happened, and its `agw-run-id` then names no run (a lookup is a
  not-found; the log line says why).
- A deploy does not cut a request: it waits, up to 180 s, for none in flight before it restarts, and a stopping process
  refuses new ones with a retryable 503 while it finishes the rest, up to 45 s (`packages/host` §Deploy, §Process).
- A request cut anyway (that cap, a crash): the next process resumes its run, finds no sink and fails it as lost; it
  never hangs.

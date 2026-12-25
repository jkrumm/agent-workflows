# The audio door

The audio process (`packages/audio`, `127.0.0.1:7792`) serves the OpenAI-compatible audio routes Iris and Hermes call, and
the live-session routes. Every request is one run of its own (concept N6): the run record carries its cost, the gateway
holds the provider keys. Callers authenticate with a door token from the local token file or the API secret (caller
`agw`); a token that is gateway-only is refused.

## Routes

| Route | Does | Run |
|-|-|-|
| `POST /v1/audio/speech` (also without `/v1`) | text to speech, mp3 (default) / opus / wav / pcm | `door.speech` |
| `POST /v1/audio/transcriptions` (also without `/v1`) | speech to text | `door.transcriptions` |
| `POST /v1/live/sessions` | create a live session | `door.live`, until the session ends |
| `GET /v1/live/sessions/:id/attach` | WebSocket: the session's events, both ways | |
| `POST /v1/live/sessions/:id/close` | end the session, answer its record | |

Speech and transcription lanes: `packages/audio/README.md`.

## Live sessions

The door speaks the provider's Live API (GPT-Live). It owns the provider socket of every session, so it sees every event,
ends a session on its caps and prices it from what the provider reports; the caller's attach socket is a relay of that
one socket. The model id is the route `audio.live` (`packages/routes/src/table/audio.ts`), never the caller's.

**Create.** `POST /v1/live/sessions` with JSON:

| Field | |
|-|-|
| `transport` | `{ "type": "webrtc", "sdp": "<offer>" }`, or `{ "type": "websocket", "format": { "type": "audio/pcm", "rate": 24000 } }` (`format` optional) |
| `voice`, `instructions`, `speech_eagerness` (`low`, `medium`, `high`) | optional, passed to the provider's session |
| `delegation` | `{ "type": "client" }`, the only kind: the caller runs a delegated task and answers on the attach socket |

Unknown fields are a 400. The answer is 201 with `id`, `transport` (the SDP answer for WebRTC), `attach_url`, `limits`
(`max_seconds`, `idle_seconds`) and `run_id` (also the `agw-run-id` header). For WebRTC the media flows between the
caller and the provider; the door never sees it, only the sideband. For a websocket session the audio is
`session.input_audio.append` events and the provider's audio events on the attach socket: attach right after the create,
nothing is buffered before it. A WebRTC create whose sideband cannot open is a 502 `live_sideband_unavailable`: a session the
door cannot cap or price is not handed out.

**Attach.** A WebSocket upgrade with the same bearer, one caller at a time (409 `live_attach_taken`). Provider events come
through verbatim; the caller's events go to the provider verbatim, except `session.start` (the door's: refused with an
`error` event) and `session.close` (the door's close, below). A WebRTC session survives its attach socket going away; a
websocket session ends (`client-gone`), its audio has no other path. A session is its creator's alone: another caller gets 404.

**Close.** `POST /v1/live/sessions/:id/close` asks the provider to close, waits up to 5 s for its final usage, and answers
the record; a repeat answers the same record:

```json
{ "id": "live_…", "status": "closed", "reason": "client",
  "usage": { "seconds": 90, "active_seconds": 60, "standby_seconds": 30 },
  "cost_usd": 0.06, "complete": true, "run_id": "…" }
```

`complete: false` means the provider's final usage never arrived: the seconds are the door's own clock, all active.

### Caps

They teach, they do not interrupt a normal session; every end states its reason in the close event.

| Cap | Value | `agw.reason` |
|-|-|-|
| a session's length | 30 minutes | `max_duration` |
| silence (no transcript delta from either side, no delegation) | 3 minutes | `idle` |
| sessions at once | 1 (409 `live_session_active`) | |

At 0.05 USD a minute a full session costs 1.50 USD. The close event is the provider's `session.closed` with the door's
account added (or one the door writes when the provider's never came):

```json
{ "type": "session.closed", "usage": { "seconds": 1800, "active_seconds": 1800, "paused_seconds": 0 },
  "agw": { "reason": "max_duration", "message": "The session reached the door's limit of 30 minutes.",
           "limit_seconds": 1800, "complete": true, "cost_usd": 1.5, "run_id": "…" } }
```

A stopping process closes the session it holds (`shutdown`). Other reasons: `client`, `provider`, `client-gone`, `error`.

### Cost record

One `door.live` run per session, started at the create and done when the session ends; its step `session` carries the
cost as the run's usage. Price: the route's per-second `unit` price, active seconds at 0.05 USD a minute and standby
(`paused_seconds`) at 0.02 (`state: standby` tier). Not in it: the 15 s a WebRTC create bills up front (credited against the
running session) and the tokens of whatever model a delegation calls. Output: `sessionId`, `reason`, `startedAt`, `endedAt`,
`seconds`, `activeSeconds`, `standbySeconds`, `costUsd`, `complete`, `loopback`.

### Loopback

`x-agw-live-loopback: 1` on the create replays recorded events instead of calling the provider (`src/live/loopback.ts`): no
provider, no spend. After `session.started` it says a German question, a client delegation and an answer, replies to
`session.commentary.append` with the same text as model speech and to `session.input_audio.append` with one transcript, and
answers `session.close` with `session.closed` carrying the elapsed seconds. The script is built from the documented event
shapes, not captured: no real session has run yet (below). A loopback session is recorded free (`costUsd` 0, usage 0); the close
answer still says what its seconds would have cost. Tests: `packages/audio/src/live/live.test.ts`; `make verify` creates
and closes a loopback session on the deployed door.

### Status: IU refuses the Live API

The door is built for the provider's documented API, and a real session cannot run until IU changes two things
(`docs/spikes/live.md`, rerun 2026-12-19, same answers):

1. Route `POST /openai/v1/live/sessions` by `session.model`. Today IU wants a top-level `model` and OpenAI refuses it, so
   a WebRTC create is a 400 `upstream_error` naming IU's refusal, and a websocket create a 502 (its socket does not open).
   A WebRTC create also needs change 2, for the door's sideband.
2. Enable WebSocket upgrades for `/openai/v1/live/sessions` and `…/attach`, and give the gateway an upgrade path for them
   (it forwards with `fetch`, which drops the upgrade: 501). The door's sideband, the websocket transport and the attach relay need it.

The wire shapes the door sends and reads (`session.start`, the `audio.format` object, the delegation events, `session.closed`'s
`usage`) come from the provider's reference pages; the spike saw none of them. Check them against the first real session.

### Driving a session

```sh
secrets-run run --env-file=.env.gateway.tpl -- bun scripts/live-session.ts --seconds 180
```

Creates a websocket session, speaks German sentences (the door's own TTS, PCM 24 kHz) every 40 s in real time, prints the
events heard, what the model said and the close record. Exits 0 only when the model answered and the record is complete.
`--loopback` runs it against the replay.

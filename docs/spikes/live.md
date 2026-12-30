# Spike: GPT-Live through the gateway

**Verdict (2026-12-30): reachable.** IU accepts Live sessions since 30 December 2026 (it routes by `session.model` and
allows WebSockets), and the gateway has an upgrade path (`docs/gateway.md` §Live voice). Measured with
`scripts/live-probe.ts`: a WebSocket session through the gateway answers `session.started`, a WebRTC create is a 201
whose peer connects, and the sideband attach to such a session opens. Everything below is the history from before that.

## Before: refused (2026-12-19)

**Verdict (2026-12-19): the Live API cannot be used through IU. No Live session was created.** IU routes a request
only by a top-level `model`, OpenAI's Live API refuses that field, and IU's front end refuses every WebSocket upgrade.
Both are IU's to fix (§What IU has to change). WebRTC itself works past the gateway: the same exchange on the Realtime
API connects, with media going directly to the provider.

Rerun: `secrets-run run --env-file=.env.gateway.tpl -- bun scripts/live-probe.ts` (mini; needs the deployed gateway and
`shared-chrome`). Spend of the spike: **0 USD** of the 5 allowed. Every Live request was refused before a session
existed. The Realtime control sessions sent silence, were closed within seconds and returned no response event; their
usage rows carry no tokens, which says nothing about media billing, since the gateway cannot see it.

## The five questions

| # | Question | Answer | Measured |
|-|-|-|-|
| 1 | Session creation for `gpt-live-1.2` | **Refused**, gateway and IU alike, in every body form | `gpt-live-1`, `1.1`, `1.2` are listed by `/openai/v1/models` |
| 2 | WebSocket session from the mini | **Impossible**: IU disables WebSockets; the gateway has no upgrade either (501) | no audio sent, no event seen |
| 3 | WebRTC: SDP exchange through the gateway | Live: **refused** as in 1. Exchange and media path work (Realtime control) | 201, ICE connected, first data channel event 0.8–1.7 s after the answer (3 runs) |
| 4 | Sideband attach and a client delegation | **Impossible**: attach is a WebSocket (503); no session to delegate from | none |
| 5 | Barge-in | **Not run**: needs a session | none |

Not measured, because no session ran: time to first audio, the delay of a delegation's result, and the cost a
three-minute call reports. The list price is 0.05 USD per active minute and 0.02 standby (developers.openai.com, model
page of `gpt-live-1.2`, read 2026-12-19), so 0.15 USD for three active minutes before the delegated model's tokens. A
WebRTC create also bills 15 s up front, credited against the running session.

No German speech was synthesized: there was no socket or track to stream it into.

## Failures, verbatim

Session creation, `POST /openai/v1/live/sessions` (hosts redacted):

| Body | Status | Answer |
|-|-|-|
| As documented (`session.model`, `transport`) | 400 | `Invalid request: Missing model name.` (IU's router) |
| Plus a top-level `model` | 503 | `[OpenAI Vendor Group Key StatusCode: BadRequest]` … `Invalid Live session request: json: unknown field "model"` (`invalid_json`) |
| Multipart with a `model` field | 503 | `Live session requests require Content-Type: application/json.` (`unsupported_content_type`) |
| `POST /openai/v1/live/connections` (Instant Connect), as documented | 400 | `Invalid request: Missing model name.` |

Also refused with `Missing model name` (one-off, not in the probe): the model as a `?model=`, `?deployment=` or
`?model_name=` query, an `x-model`, `x-litellm-model` or `model` header, urlencoded and `application/sdp` bodies.
`/openai/v1/deployments/gpt-live-1.2/live/sessions` reaches OpenAI with the path unchanged and is `NotFound` there.

WebSocket upgrades:

| Target | Answer |
|-|-|
| Gateway, `/openai/v1/live/sessions` | 501 (the gateway forwards with `fetch`, which drops the upgrade) |
| IU, `/openai/v1/live/sessions`, `…/{id}/attach`, and `/openai/v1/realtime` | 503 `WebSocket request made to a site where WebSockets are disabled.` |

`POST /openai/v1/realtime/calls` with `gpt-live-1.2`: 503, `Model "gpt-live-1.2" is not supported in realtime mode.`
(`invalid_model`). The Live API is not reachable through the Realtime routes.

## The WebRTC control (Realtime API, not Live)

Offer from headless Chrome on the mini, `POST /openai/v1/realtime/calls` through the gateway with `gpt-realtime-2.1`
(multipart: `model`, `session`, `sdp`), answer applied in the same page:

- 201 with the SDP answer; ICE `connected`; `session.created` on the data channel.
- Selected pair: local candidate `prflx`, remote candidate `host` (the provider's own address, not a `relay`), UDP
  port 3478, an address that is not IU's. **Media flows between the client and the provider**; no relay of ours is
  needed, and neither the gateway (loopback HTTP) nor IU sees it. Seen from the mini; a phone on a network that blocks
  UDP is untested.
- The gateway's usage row has 0 tokens and no cost: whatever runs on the media path is invisible to it.

It proves the path, not a conversation: no speech was sent and no response was asked for.

## Event shapes

Seen: only `session.created` on the Realtime control. **No Live event was seen.** The documented ones a build would
handle, unverified here: `session.started`, `session.input_transcript.delta`, `session.output_transcript.delta`,
`session.delegation.created` (`delegation.id`, `target: "client"`, no task text: it comes from the transcript),
`session.thinking.append` and `session.commentary.append` (`delegation_id`, `content`), `session.usage.updated` and
`session.closed` (`usage.seconds`, cumulative).

## Recommendation: WebRTC from the phone

- It needs one IU fix (routing) instead of two plus relay code in the gateway.
- The server's part is one HTTP POST the gateway already passes through; audio never crosses our machines.
- Client delegation events arrive on the data channel, so the phone can forward them to the backend and apply the
  answer. A sideband is not required for that.
- The price: without a sideband the server sees no event and cannot end a session. Cost records and session caps would
  rest on what the client reports, unless IU also opens WebSockets or a server-side hangup proves to work (untried).

## What IU has to change

1. **Route `POST /openai/v1/live/sessions` (and `/live/connections`) by `session.model`,** with no top-level `model`
   required and none forwarded. LiteLLM does this natively from 1.107 (docs.litellm.ai/docs/live_sessions). This alone
   unlocks WebRTC.
2. **Enable WebSocket upgrades** on the front end and forward them for `/openai/v1/live/sessions` and
   `…/{id}/attach`. Needed for a WebSocket session and for a server-side sideband; the gateway would then need an upgrade
   path of its own.

## For the door (plan row ic-live-door)

Its real three-minute session cannot run until change 1. Its WebSocket `attach` relay cannot work until change 2.

Built 2026-12-19 (`docs/audio-door.md` §Live sessions): the door's sideband is the provider's attach socket, so it needs change
2 for WebRTC too (the recommendation above, "a sideband is not required", gives up the caps and the cost record). Rerun the
same day: every answer unchanged.

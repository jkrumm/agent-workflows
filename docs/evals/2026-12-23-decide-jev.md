# `decide` on Jev 1.16 (2026-12-23)

**Decision: `DECIDE` moves from `decision-1` (Microsoft) to `jev-1.16.0` (TypeSafe).** The paper inbox, its largest document caller, files private bills as business costs on `decision-1`; Jev does not.

## The arms

Both models answered the same questions through the same transport; only the model id differed. The second pass (`llm.read`) was the live route in both arms. The documents are private, so only counts are here.

| Set | Documents | Kind agrees with the filed kind: `decision-1` | Jev 1.16 |
|-|-|-|-|
| Record of corrections, held out, with the memory | 58 | 43 | 22 |
| Every other filed document, held out, without the memory | 262 | 238 | 216 |

**The filed kind is not ground truth.** `decision-1` helped file these documents. Jev moved 44 filed `rechnung` documents to `other`; `decision-1` kept 37 of them. `rechnung` is defined as a cost of a software side business, "not a private bill". The agent that ran the eval read the disputed documents: none it read was a business cost.

The other differences:

- Terms and withdrawal notices: Jev is unsure of the kind more often, so more of them wait for a person. Without the memory it would file 219 of 262 on its own, `decision-1` 234.
- The human-decided kinds (13 in the record): 3 right on both models, 2 to 3 for `decision-1` over two runs.

## Splitting and limits

30 stacks of four filed documents each, 90 real boundaries and 112 pages that continue a document:

| | `decision-1` | Jev 1.16 |
|-|-|-|
| Boundaries found | 89 | 87 |
| False boundaries (of them at 0.8 or more) | 4 (2) | 2 (0) |
| Stacks split right with no doubt | 25 | 25 |

A 60 000-character state and a choice of 255 options both work on Jev. Median latency of a classification: 0.26 s against 0.61 s. Input tokens: 6 % more for the same calls.

## What it cannot say

- The disputed documents were judged by one reader who knew the arms, not blind and not by the owner.
- The eval judges (`research`, `otel`, `brain`, `digest`) also run on `decide` and were not measured. Their judged scores before and after this change are not comparable.
- The route now depends on Requesty, whose account has answered 402 and 503 before. There is no fallback: a failed call fails its caller.

Revert: set `DECIDE.call.model` back to `decision-1`; the rate is the same.

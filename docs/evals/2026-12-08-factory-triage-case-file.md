# factory.triage on the EASY tier: the case-file eval (2026-12-08)

**Decision: `factory.triage` moves back to `EASY` (Haiku high, `EASY.call`).** Both arms pass all 22 cases; the EASY arm costs about 14 times less per call.

## Why it was measured

`factory.triage` moved from `EASY` to `HARD` on 2026-11-21, when the judges began reading the case file, with no quality measurement. The estimate at the time was about $71 a week on HARD against about $3.6 on the Haiku tier for the same tokens. The owner's condition: an eval with case-file cases decides it.

## The arms

Suite: `packages/host/src/workflows/factory-triage/eval/cases.jsonl`, 22 cases, scorer `2026-11-14.1`, one repetition per arm. Baseline: `agw eval run factory-triage --yes`. EASY arm: the same command with `--arm`, a route patch of `model` and `effort` taken from `EASY.call` (ceiling, rate and wire unchanged).

| Arm | Route | Pass | Checkpoint | Errors | Cost per call | Wall mean | Tokens mean |
|-|-|-|-|-|-|-|-|
| baseline | HARD (Sonnet 5.5, medium) | 22 / 22 | 22 / 22 | 0 | $0.0056 | 1.33 s | 3,472 |
| EASY arm | EASY (Haiku 5.5, high) | 22 / 22 | 22 / 22 | 0 | $0.00036 | 2.57 s | 4,016 |

Pass and checkpoint are the single repetition per arm. Cost, wall and tokens are the paired means of `agw eval compare factory-triage` (22 paired cases), pooled over each fingerprint's runs.

Paired differences, EASY against baseline, with 95 % CIs from the compare:

- Cost: −$0.0053 a call (−0.0079 to −0.0034).
- Wall: +1.24 s a call (+0.76 to +1.75).
- Tokens: +545 a call (+318 to +789).
- Pass, pooled over the baseline fingerprint's earlier runs: 0.89 on the baseline, 1.00 on EASY. The single repetition above is the count the plan uses.

## Consequence

Row one of the plan's table applies: the EASY arm passes as many cases as the baseline (22 against 22). `factory.triage` moves to `EASY.call`; the entry comment, the tier test and the README Route paragraph move with it.

## Limits

One repetition over 22 public placeholder cases; a difference of one or two cases is inside the noise. No human check. The EASY arm is slower per call and uses about 16 % more tokens; the judge runs in a background loop, so the cost decides.

Decided: `factory.triage` on `EASY.call` (Haiku high): 22 of 22 pass against 22 of 22 on HARD, about 14 times cheaper per call. Revert: set the entry back to `HARD.call` and move it back to the HARD list in `index.test.ts`.

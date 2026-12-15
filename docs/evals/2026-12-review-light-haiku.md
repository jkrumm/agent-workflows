# Review light tier on Haiku: baseline and trial

Owner answer (2026-12-08, round 2): run the trial. `SEATS.light` moves from Sonnet medium to the Haiku tier at effort high;
`standard` (Sonnet medium) and `deep` (Sonnet high, one verifier) stay. The keep-or-revert read is plan row
`uq-agw-review-light-read`, 7 days after the trial start below.

## Baseline (the 7 days before the change)

Figures from `agw review stats --by tier --since 7d --format json`, window from 2026-12-01T16:35Z, all repositories.
Fix-follow from `factory read fix-follow --days 7` for agent-workflows (the packet read is closed to a lead's token).

| Tier | Jobs | Round-1 jobs | Round-1 clean rate | Important findings | Important precision | Abandoned | Stalled |
|-|-|-|-|-|-|-|-|
| light | 1178 | 415 | 0.892 (370 of 415) | 119 | 0.916 | 53 | 33 |
| standard | 1734 | 1106 | 0.663 | 685 | 0.944 | 54 | 92 |
| deep | 612 | 497 | 0.549 | 364 | 0.981 | 23 | 18 |

- agent-workflows fix-follow, 72 h: 1 of 14 ships due (share 0.071); 7 days: no ship old enough yet.

## Trial

- Change: `SEATS.light = { model: 'haiku', effort: 'high' }` (`packages/host/src/review/route.ts`), the seat schema
  widened to `sonnet` or `haiku` (`packages/host/src/review/schema.ts`).
- Comparison: the 7 days after the trial start against the baseline above, every light job switched (no job-hash split).
- Trial start: 2026-12-08T16:53:04Z (release c2220e6a08cc live; `make verify` PASS). Light jobs from this time run on Haiku at high effort.

## Read (2026-12-15, 7 days after the trial start)

Figures from `agw review stats --by tier --since 2026-12-08T16:53:04Z --format json` (light group, all repositories) and
`factory read fix-follow --days 7` for agent-workflows. The plan's `factory read packet` is refused to a lead's token (403), so fix-follow comes from its own verb, as the baseline did.

| Light | Baseline | Trial (7 days) | Check |
|-|-|-|-|
| Jobs (abandoned) | 1178 | 926 (22) | at least 20 submitted: pass |
| Round-1 clean rate | 0.892 | 0.860 (276 of 321) | not more than 0.05 below: pass (-0.032) |
| Important precision | 0.916 | 0.882 | at or above 0.88: pass (margin 0.002) |
| agent-workflows fix-follow, 72 h | 0.071 | 0.042 (1 of 24 due) | not above baseline: pass |

Fix-follow over 7 days: no ship old enough yet (due7d 0), so the 72 h share is the read.

Row taken: all four pass, so **keep**. `SEATS.light` stays Haiku at high effort. Revert not taken.
Important precision cleared 0.88 by 0.002; the next read on this seat is a new plan row, not this one.

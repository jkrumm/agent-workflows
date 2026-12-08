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

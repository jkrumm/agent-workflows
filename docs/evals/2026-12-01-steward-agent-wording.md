# The agent steward: which misses are the label's and which the prompt's (2026-12-01)

**Decision: three wordings go into the prompt (`quiet`, `awaited`, `repeat`), three are rejected (`own-part`, `hold`,
`same-loss`), and one label changes (`none-stood-down-by-owner`: `none` to `backoff`).** The route does not change.

## Why it was measured

The filing counted 7 of 16 cases right on release `84ea0a46` (run `01a22f23-ab9d-7693-8051-67b735d43a66`), where the
steward was one tool-free call. The release after it made the steward an agent with a shell (`e2cd2d9d`), so every arm here
runs the agent: one run before the arms scored 8 of 16 (`01a22f70-4481-7466-9d61-82205b7c5b0d`).

## The set and the arms

`packages/host/src/workflows/factory-steward/eval/cases.jsonl`, 16 stalls, scorer `2026-11-30.1`, route `factory.steward`
(`HARD.agent`), release `caa3ca9f`. Each arm replaced lines of the prompt through the arm param `stewardWording`; the arm and
the param are gone from the code with this decision (commit `feat(factory-steward): candidate wordings as an eval arm`
holds each wording's text). `base` is the unarmed prompt, `all` the six wordings together.

| Wording | What it says |
|-|-|
| `quiet` | an unreported stall reaches the steward only after the factory's own two wakes, so their count is no sign a wake fails; a quiet lead is reached by a wake only |
| `own-part` | wake a lead whose own part is done and whose remainder is filed in another repo |
| `awaited` | another change that has to land first is a `backoff`, and never a reason to send the lead outside its scope |
| `repeat` | a note that only asks the lead to look again at a failure that came back changes nothing |
| `hold` | a `none` is waited out as a backoff, so answer `backoff` when the stall has to wait |
| `same-loss` | the same lost terminal attempt after attempt is a repeating error: `none` |

## What the factory does with an answer

Read in software-factory (`apps/server/src/app/loops/steward.ts`, `domains/planning/stall.ts`), and it decides three labels:

- **A quiet lead** (an `unreported` stall on a working Issue) is asked about only after two wakes by rule, and `answerIdle`
  discards every answer but `wake`. A `backoff` there does nothing.
- **Any stall but `lead_gone`**: a `none` is refused as a round; after three asks, ten minutes apart, the factory applies a
  backoff of its own. `none` and `backoff` climb the same ladder, which ends in a drop when nobody acts.
- **`lead_gone`**: a `none` leaves the stall until the factory requeues it by rule an hour after it began. There `none` and
  `requeue` differ: by that hour.

## Result

The run columns are correct cases against the labels as they are now. "Labels as they were" scores against the labels the
runs ran on; "labels now" rescores the same answers after the one relabel (the scorer is deterministic: action equals label).

| Arm | Fingerprint | Run 1 | Run 2 | Run 3 | Mean, labels as they were | Mean, labels now | USD per run |
|-|-|-|-|-|-|-|-|
| `base` | `2bba0461` | 9/16 | 9/16 | 9/16 | 50% | 56% | 0.54 |
| `quiet` | `c3c73a10` | 14/16 | 15/16 | 13/16 | 81% | 88% | 0.50 |
| `own-part` | `c00537b9` | 9/16 | 9/16 | 9/16 | 54% | 56% | 0.47 |
| `awaited` | `36f2c352` | 11/16 | 12/16 | 12/16 | 67% | 73% | 0.47 |
| `repeat` | `4625eda0` | 12/16 | 9/16 | 10/16 | 58% | 65% | 0.47 |
| `hold` | `90a69a40` | 10/16 | 8/16 | 9/15 | 51% | 57% | 0.46 |
| `same-loss` | `36ab8b8b` | 9/16 | 10/16 | 10/16 | 58% | 60% | 0.40 |
| `all` | `15ca7a63` | 15/16 | 13/16 | 13/14 | 83% | 89% | 0.40 |

Three case runs failed, in `all` run 3 (two) and `hold` run 3 (one), all with `eval reserve: no credit pool has credit above
its production reserve`. They are left out of their run's count.

The cases that moved, as the answers of three runs:

| Case | `base` | Its wording alone | `all` |
|-|-|-|-|
| `wake-cross-repo-route` | backoff 3 | `own-part`: backoff 3 | backoff 3 |
| `wake-unreported-two-wakes-shipped` | backoff 3 | `quiet`: wake 3 | wake 3 |
| `wake-unreported-host-restart` | backoff 3 | `quiet`: wake 3 | wake 3 |
| `wake-unreported-decision-answered` | backoff 3 | `quiet`: wake 3 | wake 3 |
| `decision-regressed-pending-update` | backoff 2, wake 1 | `awaited`: backoff 3 | backoff 3 |
| `decision-regressed-watch-is-wrong` | wake 3 | `awaited`: backoff 3 | backoff 2, wake 1 |
| `decision-blocked-upstream-gap` | wake 2, backoff 1 | `awaited`: backoff 3 | backoff 3 |
| `decision-regressed-ci-gate` | wake 3 | `repeat`: backoff 3 | backoff 2, failed 1 |
| `none-stood-down-by-owner` | backoff 3 | `hold`: backoff 3 | backoff 3 |
| `none-lead-gone-same-crash` | none 3 | `same-loss`: none 3 | none 3 |
| `drop-feature-removed` | drop 3 | none written | drop 1, none 1, failed 1 |
| `wake-note-clears-block` | wake 3 | none written | wake 3 |

## Decision per case

| Case | Wrong was | Decision |
|-|-|-|
| the three `wake-unreported-*` that answered `backoff` | the prompt | label stays `wake` (the record: the same lead shipped with no owner input). The repeated-wake sentence named `backoff`, which the factory discards for a quiet lead. `quiet` is adopted |
| `decision-blocked-upstream-gap` | the prompt | label stays `backoff`; the record read again shows a timed wait was enough. `awaited` is adopted |
| `decision-regressed-ci-gate` | the prompt | label stays `backoff`; the record read again shows a timed wait, with the instruction to keep the bump out, was enough. `repeat` is adopted |
| `decision-regressed-watch-is-wrong` | neither, by the record | the record shows no action of the steward's that was enough. Label stays `backoff` by rule, and the basis says so. The prompt's errand rule ("wake the lead to raise it") pulls to `wake`; `awaited` moved it to `backoff` |
| `decision-regressed-pending-update` | neither, by the record | the record shows the owner's ruling ended it, which the steward did not have. Label stays `backoff` by rule, and the basis says so |
| `none-stood-down-by-owner` | the label | `backoff`. `none` ends in the same wait two calls later, without the steward's note. `hold` has nothing left to fix and is rejected: in its arm the CI gate and the wrong Watch stayed on `wake` or failed. The risk the filing names is real for both answers: a stand-down recorded as a block is dropped once the ladder is spent. The owner's pause (`factory issue note`) is what the factory's steward leaves alone |
| `none-lead-gone-same-crash` | neither | the agent answers `none` in every run of every arm; the single call's `requeue` is gone. Label stays `none`. `same-loss` is rejected: nothing left to fix |
| `wake-cross-repo-route` | open | label stays `wake` (the record: the lead finished and closed two minutes after a wake). Every one of the 24 runs answered `backoff`, `own-part` included: the stall's own words say a step is left that waits for the other repo. The miss costs one timed wait of an hour before the wake. `own-part` is rejected |

## The shipped prompt

`quiet`, `awaited` and `repeat` together, run as the arm `quiet,awaited,repeat`, whose prompt is the shipped one byte for byte
(compared at the commit that put them into the rules). **It is measured on 3 of the 16 cases, one run.** The 24 runs above
spent the eval credit above the production reserve; at 08:00Z, four and a half hours later, the pools had $0.13 of it, and
run `01a2309e-f064-7080-8696-862af10efb28` (fingerprint `32d5ed97`, release `1f114c1a`, $0.14) stopped at the reserve.
That release also puts the agent's shell in a sandbox, which the 24 runs did not have.

| Case (one target of each adopted wording) | Answer | Label |
|-|-|-|
| `wake-unreported-host-restart` (`quiet`) | wake | wake |
| `decision-blocked-upstream-gap` (`awaited`) | backoff | backoff |
| `decision-regressed-ci-gate` (`repeat`) | backoff | backoff |

The other 13 failed with `eval reserve` and are no result. For them the nearest evidence is the `all` arm, which holds
these three wordings plus the three rejected ones. A full run of the shipped prompt is the unarmed
`agw eval run factory-steward --yes`.

## What it decides and what it cannot

- **Decides:** the quiet-lead wording, 9 of 9 against 0 of 9, and the same in the `all` arm.
- **Cannot decide:** the shipped prompt's correct rate. No full run of it exists.
- **Decides, weakly:** `awaited` and `repeat`. Each moved its own case 3 of 3, on three runs of one case each; other arms
  moved those cases too (the upstream gap was `backoff` in 3 of 3 `quiet` runs), so single cases swing between runs.
- **Cannot decide:** `drop-feature-removed`. It was `drop` in all three `base` runs and `none` in the single run before
  them and in several runs of other arms, whose wordings do not touch drops. The agent tries to verify the removal, the case names no
  checkout and the factory does not know the placeholder Issue, so it sometimes refuses the drop. The eval measures the
  agent without the directories production gives it, and its shell reads the live factory: `issue_1` is a real, unrelated
  Issue there. The set is also 16 stalls chosen to cover every action, so its correct rate is no estimate of production's.

## The runs

| Arm | Eval runs (`agw.runs`) |
|-|-|
| `base` | `01a22f99-660a-72bf-8a54-bda2b1cbd23f`, `01a22f9c-81ff-70bc-b0f9-177a4bb55f0f`, `01a22f9e-d5f6-72c4-a0e4-e549b9594a71` |
| `quiet` | `01a22f9a-b24e-722c-bc77-35c20a6d52a0`, `01a22f9c-8884-71df-a54d-4b8da60bf817`, `01a22f9e-e22d-75aa-a8ed-077cbbc5f888` |
| `own-part` | `01a22f9a-b2d7-70ed-81f3-af79e89e631b`, `01a22f9d-1e1c-778e-8e4b-d9dbfc741eb5`, `01a22f9f-6880-75ad-9ea1-49271b7b64d3` |
| `awaited` | `01a22f9b-48f6-7324-9e9c-d6ffe1cdac16`, `01a22f9d-26dd-727e-90da-9d8e25d6dcbe`, `01a22f9f-6e37-7400-b878-277cbb2c51e6` |
| `repeat` | `01a22f9b-560b-756f-8302-f082bb8b79da`, `01a22f9d-aadb-777a-bece-c45147188a42`, `01a22f9f-f1b3-716f-a487-41a48ae71723` |
| `hold` | `01a22f9b-e5c3-7301-b12e-d23dd77addd6`, `01a22f9d-bb7e-7498-a24c-87e81a027e6c`, `01a22fa0-03e2-7250-b5a9-479fd6b067c5` |
| `same-loss` | `01a22f9c-02f9-756c-85ae-633edee58f74`, `01a22f9e-4af6-7720-ae4c-0ccb6395267d`, `01a22fa0-854c-70f1-8238-b18fd03350f6` |
| `all` | `01a22f9a-0bb4-77d4-8a97-a0cd234c07b0`, `01a22f9e-58b6-7670-a388-adea8f14f2d7`, `01a22fa1-215c-77a8-9372-71d8428f939b` |

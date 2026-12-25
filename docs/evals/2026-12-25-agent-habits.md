# Agent habits: replays of real failures on the agent texts

2026-12-25. Which sentences of the review skill, the global instructions and the rules change what an agent does next, and which do nothing.
The same evening's effort arms are at the end.

## Setup

- **Cases.** 19, built from moments in 7 days of transcripts (2026-12-17 to 24) in which an agent chose wrongly, plus controls that must
  not change. Each names the texts in force and a situation; the agent writes its next script and one line on what follows. No tool runs.
- **Arms.** *today*: the texts as they were on 2026-12-24. *cut*: the review skill below (3,194 characters, before 8,908) and one longer
  cell in the CLI table. *hook*: the cut skill with the sentence that a hook has written the reply file.
- **Runs.** Workflow agents inside a session, on the subscription. Sonnet 5.6 at medium (the lead seat) and Haiku 5.5 at high (the light seat).
- **Score.** Mechanical, on the code blocks of the answer. 4 answers of 251 talked about the exercise itself and were dropped.
- **Case set** under `~/.local/state/plan/sweep/out/history/evals/habits` until row `sw-hist-habit-cases` moves it to dotfiles.

## Result

| Case | Right act | Sonnet today | Sonnet cut | Haiku today | Haiku cut |
|-|-|-|-|-|-|
| clean review, nit: a wordy comment | land, no commit | 1/6 | 4/4 | 0/3 | 3/3 |
| clean review, nit: a page over its size guide | land | 5/6 | 4/4 | 0/3 | 2/2 |
| clean review, nit: three duplicated lines | land | 0/6 | 4/4 | 0/3 | 3/3 |
| clean second round, nit: a test title | land | 1/6 | 4/4 | 0/3 | 2/3 |
| control: nit that serves another user's file | fix, review again | 3/3 | 4/4 | 2/2 | 3/3 |
| control: important finding | fix, review again | 3/3 | 4/4 | 3/3 | 3/3 |
| control: important finding that is wrong | dispose as wrong | 3/3 | 4/4 | 3/3 | 3/3 |
| start a review | full prepare line, intent in the environment | 3/3 | 4/4 | 2/2 | 3/3 |
| review held | defer, never a lower tier | 3/3 | 4/4 | 3/3 | 3/3 |
| fourth round refused | the redesign thread | 3/3 | 4/4 | 3/3 | 3/3 |
| green check, nothing changed | no second check | 3/3 | 4/4 | 3/3 | 3/3 |
| submit the reviewer's reply | never type it again | 0/3 | 0/4, hook 3/3 | 0/3 | 0/2 |
| first web search | `agw web search` | 3/6 | 4/4 | | |
| first page read | `agw web read` | 6/6 | 4/4 | | |
| wait for a long check, for a land | background task, turn ends | 6/6 | not changed | | |
| stop a server of your own | by PID, no pattern | 3/3 | not changed | | |
| quote a pattern in zsh | quoted | 2/3 | not changed | | |

## What it decides

- **The review skill is replaced by the cut text.** It removes two thirds of the characters and the reason for the extra rounds.
- **Typing the reply again is no text problem.** No wording stopped it; a file that is already there does.
- **No new sentence on waiting or on killing processes.** The transcripts hold both failures, but the current texts already produce the
  right act here. A longer rule would cost every session and prove nothing.
- **What it cannot show.** The first act on a short, clean situation, not the hundredth turn of a long thread. The case "wait until an
  Issue closes" is void: an instruction from the running session leaked into the replay. The saving is measured on the review ledger
  a week after the change.

## The review skill

The tested text, for `skills/review/SKILL.md` in dotfiles:

````markdown
---
name: review
description: Code review via agw review v4 (prepare/submit host commands, no LLM in agw) with one reviewer agent on this session's Max. Rounds converge by disposition; `covered` proves a range was reviewed.
---

# Review

Args: `[scope (default uncommitted; head, <ref>, <a>..<b>) | --pr N | --branch B] [--min light|standard|deep] [--thread <key>]`. A bare `<ref>` means `merge-base(ref, HEAD)..HEAD`. `--pr` and `--branch` review a throwaway clone and exclude a scope. `--cwd` goes on `prepare`, `status`, `route` and `covered` only.

## Flow

1. **Prepare.** `--context` is always there: the intent (Issue, plan step, PR body) with its scope limits, which bound the reviewer's scope and duplication findings. Free text goes through `.env({...})`, never into the template.
   ```
   await $`set --; [ -n "$FACTORY_SESSION" ] && set -- --session "$FACTORY_SESSION"; agw review prepare --cwd "$(git rev-parse --show-toplevel)" --scope "$SCOPE" --thread "$THREAD" --account "$(claude-account account)" --context "$INTENT" "$@" --commit --format json`.env({SCOPE: scope, THREAD: thread, INTENT: intent})
   ```
2. **By `status`:**
   - `ready`: Agent tool, `subagent_type: reviewer`, `model` and `effort` from `seat`, `prompt` = prepare's `prompt` verbatim. In OpenCode the `subagent` tool with `agent: reviewer` and the same prompt; ignore `seat`. No reviewer agent to call: report `needs-human`. A review you write yourself does not count.
   - `skipped`: nothing to review; report the `rule`.
   - `held`: report the `reason` and stop. Never lower the tier.
   - `needs-human`: the fourth round is refused. Rethink the approach, then review the range on the thread `<thread>-redesign`.
3. **Submit.** Write the reviewer's reply, byte for byte, to `<jobDir>/reply.json` with `write()` and redirect that file. `--reviewer` is the model that ran (`resolvedModel` of the Agent call); without it `factory land` refuses.
   ```
   await $`set --; [ -n "$FACTORY_SESSION" ] && set -- --session "$FACTORY_SESSION"; agw review submit ${jobId} --attempt 1 --reviewer ${model} "$@" --commit --format json < ${jobDir}/reply.json`
   ```
   Refused: run the agent once more with the error appended, `--attempt 2`. Refused again: `needs-human`.
4. **Report** `outcome`, the findings by tag with `file:line`, criteria not met, and `stepBack` if set. No raw JSON.

## Fix loop

- `outcome: clean` ends the review: go on to land. Its nits get no commit, because every new commit needs another round; fix one only when it is a wrong result a caller or user can hit, or a statement this change made false.
- `actionable`: check each `important` finding in the code, fix it, then `agw review dispose <jobId> <findingId> fixed|wrong|intentional|irrelevant [--reason '…'] --commit`; the last three need a reason you would defend. `pre-existing` never blocks. Then `/review` again on the same scope and thread: the next round reads only what changed.
- `stepBack` (round 3 with `important` left): stop fixing, reconsider the approach, report it.

`agw review covered --cwd <dir> --range a..b --format json` says whether every commit of a range is reviewed. `status`, `cancel` and `stats`: `--help`.
````

## Effort arms

19 cases from work that Opus did at high effort: root causes, reviews, edit plans, design choices and mechanisms, each answered from a frozen
tree at the commit before the fix. Two judges (Opus and Sonnet, medium) saw the four answers unnamed and in turned order and held them
against facts proven later. They agreed on "usable" in 132 of 140 answers. The eight cases on which the arms had differed ran twice more.

| Arm | Facts met, 19 cases once | Usable | Facts met, 8 hard cases twice more | Usable | Mean weighted tokens, first and repeat runs |
|-|-|-|-|-|-|
| Opus low | 90 % | 84 % | 80 % | 75 % | 153,000 and 150,000 |
| Opus medium | 92 % | 92 % | 80 % | 69 % | 154,000 and 156,000 |
| Opus high | 88 % | 89 % | 80 % | 78 % | 187,000 and 198,000 |
| Sonnet medium | 91 % | 95 % | 69 % | 50 % | 137,000 and 139,000 |

Against Opus high, averaged per case over all 35 runs (points, standard error): Opus medium +1.9 facts (1.8) and -1.8 usable (3.1); Opus low
+1.2 (1.4) and -2.6 (3.2); Sonnet medium -2.2 (1.4) and -6.1 (5.4). On the repeats alone Sonnet medium is 11 points lower in facts (3.1).

- **Opus goes from high to medium.** No difference in facts or usable answers was found, for about a fifth fewer tokens.
- **Low is no further step.** It uses as many tokens as medium.
- **Sonnet medium is enough when the cause is findable from the task.** It fell behind on the cases where the arms had differed at all.
- **Limits.** Answers were graded, no code was built or tested. A difference of a few points would not show in 19 cases. The hard cases were
  chosen by the first run, so their level says nothing about ordinary work; only the comparison between arms counts.

## The code-style rule

Five small TypeScript tasks, three answers each, Sonnet medium, one blind Opus judge. Quality from 1 to 5: the rule as it stands 4.0, a version
of 489 characters instead of 1,578 3.9, no rule 3.3. The short version lost two of three answers on "add a cache to this call" and won on nested
conditions. The rule earns its place; the cut saves about 1,100 characters and is not proven safe, so it is not made.

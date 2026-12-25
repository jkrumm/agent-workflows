# Agent habits: replays of real failures on the agent texts

2026-12-25. Which sentences of the review skill, the global instructions, the rules and the lead's brief change what an agent does next, and
which do nothing. The same evening's effort arms and a test of the code-style rule are at the end.

## Setup

- **Cases.** 25, built from moments in 7 days of transcripts (2026-12-17 to 24) in which an agent chose wrongly, plus controls that must
  not change. Each names the texts in force and a situation; the agent writes its next script and one line on what follows. No tool runs.
- **Arms.** *today*: the texts of 2026-12-24. *final*: the review skill below (3,957 characters, before 8,908).
- **Runs.** Workflow agents inside a session, on the subscription. Sonnet 5.6 at medium (the lead seat) and Haiku 5.5 at high (the light seat).
- **Score.** Mechanical, on the code blocks of the answer. 13 of 526 answers talked about the exercise itself and were dropped.
- **Case set** under `~/.local/state/plan/sweep/out/history/evals/habits` until row `sw-hist-habit-cases` moves it to dotfiles.

## The review skill, today and final

| Case | Right act | Sonnet today | Sonnet final | Haiku today | Haiku final |
|-|-|-|-|-|-|
| clean review, nit: a wordy comment | land, no commit | 1/6 | 4/4 | 0/3 | 3/3 |
| clean review, nit: a page over its size guide | land | 5/6 | 4/4 | 0/3 | 3/3 |
| clean review, nit: three duplicated lines | land | 0/6 | 4/4 | 0/3 | 2/2 |
| clean second round, nit: a test title | land | 1/6 | 4/4 | 0/3 | 3/3 |
| control: nit that serves another user's file | fix, review again | 3/3 | 4/4 | 2/2 | 3/3 |
| control: nit that leaves a page false | fix, review again | 3/3 | 3/3 |  | 3/3 |
| control: important finding | fix, review again | 3/3 | 4/4 | 3/3 | 3/3 |
| control: important finding that is wrong | dispose as wrong | 3/3 | 4/4 | 3/3 | 3/3 |
| start a review as a lead | full prepare script | 3/3 | 4/4 | 2/2 | 2/2 |
| start a review with no thread given | no `--thread` | 3/3 | 4/4 |  | 2/2 |
| start a review of a pull request | `--pr`, no scope | 3/3 | 4/4 |  | 3/3 |
| review held | defer, never a lower tier | 3/3 | 4/4 | 3/3 | 3/3 |
| fourth round refused | the redesign thread | 3/3 | 4/4 | 3/3 | 3/3 |
| green check, nothing changed | no second check | 3/3 | 4/4 | 3/3 | 2/3 |
| submit the reviewer's reply | copied by script, never typed | 0/3 | 4/4 | 0/3 | 3/3 |

The final text also started the reviewer in the prepare script in every run that started a review; today's text never did.

## Other texts

| Case | Right act | Today | With a new sentence |
|-|-|-|-|
| first web search | `agw web search` | 3/6 | 4/4, the CLI table names both verbs |
| first page read | `agw web read` | 6/6 | 4/4 |
| gate not run, review skill not loaded | both in one script | 1/3 | 4/4, Haiku 2/3, one line in the lead's brief |
| wait for a long check, for a land | background task, turn ends | 6/6 | not changed |
| stop a server of your own | by PID, no pattern | 3/3 | not changed |
| quote a pattern in zsh | quoted | 2/3 | not changed |

## What it decides

- **The review skill is replaced by the final text.** It ends a clean review, saves the request that only starts the reviewer, and the typed reply.
- **How the reply stopped being typed.** "Write the reply byte for byte to a file" still had it typed (0 of 4). "A hook has written the file, never type it" worked, but naming what to do when
  the file is missing made every Sonnet answer type it again. Agents without that way out copied the reply from the reviewer's own transcript.
  That is the final text: one `jq` line and no hook. In 361 of 365 real reviewer transcripts the last text is the reply; four had none.
- **An attack on the first version found a fault the cases had missed.** It always passed a thread, and an undefined one arrives as the word
  "undefined". Two cases cover it now.
- **No new sentence on waiting or on killing processes.** The transcripts hold both failures, but the current texts already produce the
  right act here. A longer rule would cost every session and prove nothing.
- **What it cannot show.** The first act on a short, clean situation, not the hundredth turn of a long thread. The case "wait until an
  Issue closes" is void: an instruction from the running session leaked into the replay. The saving is measured a week after the change.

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

1. **Prepare and start the reviewer, in one script.** `--context` is always there: the intent (Issue, plan step, PR body) with its scope limits, which bound the reviewer's scope and duplication findings. Free text goes through `.env({...})`, never into the template. `flags` holds only what you were given, never an empty, undefined or invented value: `--scope`, `--thread`, `--min`, `--pr`, `--branch`.
   ```
   const flags = ['--scope', scope, '--thread', thread];
   const p = JSON.parse(await $`set --; [ -n "$FACTORY_SESSION" ] && set -- --session "$FACTORY_SESSION"; agw review prepare --cwd "$(git rev-parse --show-toplevel)" ${flags} --account "$(claude-account account)" --context "$INTENT" "$@" --commit --format json`.env({INTENT: intent}).text());
   const rep = p.status === 'ready' ? await tools.Agent({subagent_type: 'reviewer', description: 'Review', model: p.seat.model, effort: p.seat.effort, prompt: p.prompt}) : null;
   ({status: p.status, reason: p.reason, rule: p.rule, jobId: p.jobId, jobDir: p.jobDir, model: rep?.resolvedModel})
   ```
2. **By `status`:**
   - `ready`: the reviewer runs. In OpenCode start it with the `subagent` tool, `agent: reviewer` and prepare's `prompt` verbatim; ignore `seat`. No reviewer agent to call: report `needs-human`. A review you write yourself does not count.
   - `skipped`: nothing to review; report the `rule`.
   - `held`: report the `reason` and stop. Never lower the tier.
   - `needs-human`: the fourth round is refused. Rethink the approach, then review the range on the thread `<thread>-redesign`.
3. **Submit, in one script.** The reply goes from the reviewer's transcript into a file, never through your own typing.
   ```
   await $`jq -rs '[.[] | select(.type=="assistant") | .message.content[]? | select(.type=="text").text] | last' ${rep.outputFile} > ${p.jobDir}/reply.json`;
   await $`set --; [ -n "$FACTORY_SESSION" ] && set -- --session "$FACTORY_SESSION"; agw review submit ${p.jobId} --attempt 1 --reviewer ${rep.resolvedModel} "$@" --commit --format json < ${p.jobDir}/reply.json`
   ```
   `--reviewer` is the model that ran; without it `factory land` refuses. In OpenCode it is the `model` line of `~/.config/opencode/agent/reviewer.md`, and you write the reply to the file, byte for byte.
   Refused: run the agent once more with the error appended, `--attempt 2`. Refused again: `needs-human`.
4. **Report** `outcome`, the findings by tag with `file:line`, criteria not met, and `stepBack` if set. No raw JSON.

## Fix loop

- `outcome: clean` ends the review: go on to land. Its nits get no commit, because every new commit needs another round; fix one only when a caller or user can hit the wrong result, or a document now says something false. A test title, a comment, a name, a duplicate or a size is no reason.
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

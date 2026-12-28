# Review v4 (agw's side)

One routed reviewer agent on the Max subscriptions; agw only prepares the job, ingests the agent's JSON reply and keeps
the ledger. **No LLM call anywhere in this module.** The agent: the dotfiles
`agents/reviewer.md` (installed at `~/.claude/agents/reviewer.md`, the file `prepare` fingerprints). Review v1 (the LLM `agw review` workflow) is deleted; the process helpers live in
`src/process.ts`, the clone helpers (`cloneForRef`, `removeEscapingSymlinks`, `sweepStaleClones`) in `clone.ts` and the
scope checks in `scope.ts`.

Public surface: `createReviewService(ports)` → `prepare | submit | dispose | status | route | covered | stats`, and
`reviewOperations(service, logger)` → the host operations (`boot.ts` merges them into `reads`). Ports: `pool` (its own, max 2),
`schema`, `stateDir`, `git` (`route.ts` `gitRunner`), `quota?` (the fleet's quota reader in the host), `now?`, `env?`.
A `ReviewError` (unknown job, abandoned, files mismatch, bad state, bad cwd or ref) answers 400 with its message, so the
CLI exits non-zero naming it.

## Commands

| Command | What |
|-|-|
| `agw review prepare --cwd <dir> [--scope uncommitted\|head\|<ref>\|<a>..<b> \| --pr N \| --branch B] [--context] [--min] [--thread] [--account] [--session <id>]` | Thread, round, route, quota reading, deep cap, job dir. `status`: `ready` (run the agent with `prompt`, also in `promptFile`, on `seat`; `reused` when it is the prepared job of an identical earlier call), `skipped` (tier none), `held` (the deep cap; wait, the tier is never lowered), `needs-human` (a 4th fix-loop round: three in a row ended with an important finding) |
| `agw review cancel <jobId> [--cwd]` | A `prepared` job is abandoned and its tree removed → `{status: 'cancelled', jobId}`. A submitted or abandoned job is refused naming its state |
| `agw review submit <jobId> --attempt <n> [--reviewer <model-id>] [--session <id>] [--account <a>] [--cwd]` (reply on stdin) | REVIEW_OUTPUT v4. Idempotent per (job, attempt): the same attempt gets the stored output back, another attempt is refused naming the winner. `--account` sets the job's account only when it has none. `--reviewer` names the model that ran the reviewer agent: it is stored on the job and printed as `reviewer.model`. Without it the job is recorded as `unknown`, or `self` when `--session` equals the `--session` the job was prepared with; `covered` does not count either, and `stats --by reviewer` groups on it. agw cannot see who wrote a reply: the value is the caller's word, and a session that writes its own reply must not name a reviewer |
| `agw review dispose <jobId> <id>[,<id>...] fixed\|wrong\|intentional\|irrelevant\|open [--reason] [--cwd]`, or `<jobId> --all-open <disposition>` | The answer to findings of the job's thread; idempotent. One id: that finding. A list or `--all-open` (every open finding of the thread; `open` is refused): `{disposed: [...]}`. An id outside the thread refuses the call and disposes nothing |
| `agw review status [<jobId>] [--cwd]` | A job (a running review is `prepared`) with its `thread` id and `threadKey` (absent on jobs older than the key) and its thread's findings, or the 10 newest jobs of the repo at `--cwd` plus `stalled`: threads of the last 14 days (newest 10) whose last submitted round was actionable and that no prepared round followed, so the fix loop is not silently dropped (`prepare --thread <id>` re-reviews it) |
| `agw review route --cwd --base --head [--min]` | `routeRange` alone; no ledger (HTTP `/review/route`) |
| `agw review covered --cwd --range <a>..<b>` | Coverage of each first-parent commit; exit 0 either way, read `covered` and `state` (`covered`, `uncovered`, `no-review`); each uncovered commit carries a `reason` (below) |
| `agw review stats [--since <iso>\|<duration>] [--repo <id>] [--by tier\|rule\|prompt\|repo\|reviewer] [--bucket week]` | The ledger's quality numbers (below); read-only, JSON, no `--cwd` (HTTP `/review/stats`) |

`prepare`, `cancel`, `submit` and `dispose` change state, so the CLI asks for `--commit` (non-TTY callers must pass it).

`--cwd` is required wherever a repo is read (the CLI does not fill it). `cancel`, `submit` and `dispose` take it too and ignore it (the job names its repo), so a caller may pass it to every verb.

`review stats --since` is an ISO date or timestamp or a duration back from now (`30m`, `24h`, `7d`, `2w`; `src/since.ts`); the otel workflow's own `since` window already took durations. A workflow's `since` input stays ISO only: a workflow input is hashed for idempotent replays, and a duration resolved at parse time would hash differently on every retry.

## Scopes and the snapshot

`uncommitted` (default) reviews a **snapshot commit**: a temporary index (`GIT_INDEX_FILE`) seeded from HEAD, `git add
-A`, `write-tree`, `commit-tree -p HEAD` as `agw`. The caller's index, HEAD, refs and work tree are never written; the
blobs, tree and commit **do land in the caller's object store, unreferenced** (git's gc prunes them after its expiry).
No change against HEAD is an empty diff (tier none). `head` = HEAD~1..HEAD, `<ref>` = merge-base(ref, HEAD)..HEAD,
`<a>..<b>` as given when `a` is an ancestor of `b`; otherwise (`origin/master..HEAD` after master advanced) the diff starts at the merge base, as `a...b` does, and prepare says so in `note`: a plain `a..b` would show master's own commits reversed. The job's `base` is then the merge base, so `covered` answers for the commits of the branch. `pr`/`branch` fetch into a throwaway clone (`cloneForRef`, under `<stateDir>/review-clones/`)
and diff against the merge base with origin's default branch; that clone is the job's worktree. No path scopes.

Repo identity: origin normalized to `host/owner/name`, else the realpath of the main worktree's toplevel, so worktrees
share it. Thread: `sha256(repo \0 key)[:12]`, key `--thread` (or the 12-hex id of a thread the repo's ledger already holds, as `status` prints it: used as is), else `pr:<n>`, `branch:<b>` or `base:<base sha>@<checked-out branch>` (a detached HEAD: `base:<base sha>`), so two branches cut from one base get two threads.

## The job dir

`<stateDir>/review-jobs/<jobId>/`: `prompt.txt` (the prompt line prepare prints as `prompt`; `promptFile` is its path), `job.json` (pointers; `files.agentsMd` is in the worktree, and `files.nestedAgentsMd` lists there the `AGENTS.md` of every directory above a changed path, the root one excluded; `packages` lists at most 20 `{name, version, dir}` for the packages the changed source files import or a changed `package.json` adds: the version is what `bun.lock` at the head names, and `dir` comes from the Bun store (`node_modules/.bun`) of the caller's checkout or the main one, never from the checkout's `node_modules` links, whose workspace entries point at live code, the future of the change; a name locked in several versions stands there once for each, and no lock or no store gives an empty list; `deps.ts`), `diff.patch`
(`diff -M diffBase..head`), `stat.txt` (`--numstat --no-renames`, without the files the range deletes whole: those are in `deleted.txt`, same format, so a diff that mostly deletes leaves `stat.txt` small enough to read in one piece), `intent.md` (`--context`, the scope line, the commits
of base..head unless a snapshot), `history.txt` (15 commits on the touched paths before base), `prior.json` (≤ 20 ledger
findings of this thread on the touched paths, newest first, with the disposition as `state`; another thread's findings are never in it), `REVIEW.md`
(from base, or a note that there is none), `clones.txt` (only when the tree at head has `.fallowrc.json` or `.fallowrc.jsonc` and there is something to list: at most 10 groups of places holding the same code that the diff touches, from the `fallow` pinned in this package, `dupes --diff-stdin`, 10 s limit; test, fixtures, generated and `*.tokens.css` places are dropped, then groups left with one place; a failed or slow run logs a line and writes no file; `job.json` names it as `files.clones`; a hint, never a gate), `tree/` (a `clone --shared --no-checkout` or a parked checkout, detached at head, escaping
symlinks removed). The tree goes on submit and cancel: it is renamed into `<stateDir>/review-parked/<object store>/`, at most three per repository, and the next prepare of the repository renames the newest into its own job dir and switches it to its head, which writes only the files that differ (`checkout.ts`). Of the parked `.git` only the index is kept; the tree must be clean at the head before escaping symlinks are removed again, and an empty pool, any failure or a changed `.gitattributes` means a fresh clone. What is not parked (a fourth tree, a pr/branch clone) is renamed into `<stateDir>/review-trash/` and deleted from there behind the answer, one deletion at a time (`trash.ts`). A prepare starts a sweep of what lies in that trash (a restart's leftovers), parked trees and job trees older than 24 h and job dirs older than 14 days, at most once an hour per process and without waiting for it; a prepared job over 23 h old is not handed back.

## The ledger (migrations 0017, 0018, 0019, 0023)

`review_jobs`: one row per prepared job (`prepared → submitted | abandoned`), the route decision with its facts, the
REVIEW.md config read at the thread base (`prepare` routes every round on that config, so a REVIEW.md the change
edits cannot decide a later round's tier), the stat paths, the output, the `transport` (`in-session`; older rows may say `hidden`, migration 0018; `status` shows it, and a submitted job's REVIEW_OUTPUT as `output`). Migration 0023 adds `author_session` (the `--session` of prepare) and `reviewer` (the model submit named, `unknown` or `self`; null on a job from before it, which `covered` still counts). Migration 0019 adds `reviewer_prompt`, `verifier_prompt` and the quota reading (`ceiling`, `quota_five_hour`, `quota_seven_day`) to the jobs and `line_valid` and `anchored` to the findings (all nullable; below). `review_findings`: stable ids `<thread>-<n>`, `job_id` (first reported),
`last_job_id` (latest round that reported it), the disposition.

## Routing

`routeRange` runs the rules of `route.ts` on `numstat` (first match wins): no content change or every file in REVIEW.md
`none` → none; a `sensitive` path → deep; docs only → none, agent instructions → light; tests only → light; > 800
non-test code lines or > 3 packages → deep; a manifest → standard; ≤ 40 code lines in ≤ 3 files → light; else standard.
`--min` raises afterwards (`decidedBy: caller`).

**Byte copies.** A file deleted whole whose blob a file the range does not touch still holds (a vendored copy of a spec)
adds nothing to either line count; its file still counts, and the sensitive, package and manifest rules see it as before.
A move is not a copy. The rule then ends with `(N deleted lines of byte copies not counted)`, which `stats` drops.

**Fix round.** A round 2+ whose thread already holds a submitted deep round does not go deep again for a sensitive path
alone: `prepare` passes `threadDeep` and `decide` re-evaluates the other rules with the sensitive hits ignored. Deep by
size or packages stays deep (that rule's text); anything else is `standard` (the floor for a sensitive hit, never
light or none) with the rule `sensitive path: <p>[ (+n)] (fix round, thread already deep)`. A thread whose earlier rounds
were not deep still goes deep on a new sensitive path. `covered` calls `routeRange` without `threadDeep`, so the tier a
commit requires is unchanged, and a standard round 2 after a deep round 1 still covers it (the cover tier is the
thread's max up to the job's round). The deep cap counts deep jobs, so the standard round is not counted.

## Prompt fingerprint

`prepare` stores `reviewer_prompt` and `verifier_prompt`: the first 12 hex characters of the sha256 of `reviewer.md` and
`review-verifier.md` in `AGW_REVIEWER_AGENT_DIR` (default `<HOME>/.claude/agents`, HOME from the process env), null when
a file is unreadable. `status <jobId>` shows both; `stats --by prompt` groups on the reviewer's. The files are only read.

## Anchoring

`submit` computes, for each kept finding with a line, before the ledger transaction: `lineValid` (the file exists in the
job worktree, resolved inside it, and the line ≤ its line count) and `anchored` (the file is in `diff.patch` and the
line is within 3 lines of a changed line on the new side: an added line at its own number, a deletion at the new-side
line that follows it; renames follow `+++ b/<path>`, deleted files have no new side). A finding without a line has both
null; an unreadable worktree makes `lineValid` null and an unreadable `diff.patch` makes `anchored` null (unknown); a
missing file, a path leaving the worktree or a file the diff does not touch is `false`. They are data: a finding is never
dropped or refused for them. They appear in REVIEW_OUTPUT (when not null) and on `review_findings`.

## Acceptance criteria

The reply may carry `criteria: [{item, status: met|not-met|unclear, evidence}]`. A non-empty list is copied into
REVIEW_OUTPUT as `criteria`; a `not-met` item without an important finding is stored, not an error, and `outcome` stays
code's (`clean` without important findings). The reviewer prompt emits it (1,612 of 1,617 jobs audited on 2026-11-16 carry it); the field stays optional and a reply that carries it is stored as is.

## Stats

`agw review stats` aggregates the ledger in code (no LLM). `--since` (ISO datetime or a duration such as `7d`; a malformed one is refused) and
`--repo` (exact repo id) filter jobs by creation; jobs of repos whose id contains `/.agw-verify` or `/.agw-eval-recall`
are left out. Output `{since, by, groups: [{key, ...metrics}], total}`, groups sorted by key (`--by tier`: none, light,
standard, deep).

`--bucket week` splits the result into ISO weeks: a job belongs to the week of its `created_at`, a week starts Monday
00:00 UTC and is keyed `weekStart` (`YYYY-MM-DD`). Output `{since, by, bucket: 'week', groups: [], weeks: [{weekStart,
groups: [{key, ...metrics}]}], total}`: weeks ascending, a week without jobs is omitted, the groups of a week sorted as
without `--bucket`, a finding counted in the week (and group) of the job that first reported it, `total` over every row
selected. Without `--bucket` the output has no `bucket` or `weeks`.

| `--by` | Key |
|-|-|
| `tier` | the job's tier |
| `repo` | the job's repo id |
| `prompt` | the reviewer prompt fingerprint, `unknown` when null |
| `reviewer` | the model `submit` named, `unknown` or `self`; `unrecorded` when null: a job not submitted yet, or from before migration 0023 |
| `rule` | the normalized rule (below) |

| Rule text | Key |
|-|-|
| `sensitive path: x`, `… (+n)` | `sensitive path` |
| `sensitive path: x … (fix round, thread already deep)` | `sensitive path (fix round)` |
| `N changed non-test code lines > 800` | `size` |
| `N packages > 3: a cross-package change` | `cross-package` |
| `small: …` | `small` |
| `<rule> (raised by caller from X)` | `<normalized rule> (raised by caller)` |
| anything else | the text before the first `:` |

Metrics per group: `jobs` (submitted), `abandoned`, `prepared` (in flight); `wallS` `p50` (nearest rank) and `max` over
submitted jobs (`submitted_at − created_at`, null when none); `round1` `jobs`, `clean` (`output.outcome = clean`) and
`cleanRate` (null without round-1 jobs); `findings` by tag (`important`, `nit`, `preExisting`) and `dispositions` per
tag for `important` and `nit` (`open`, `fixed`, `wrong`, `intentional`, `irrelevant`), both attributed to the job that
first reported the finding; `precision` for `important` and `nit` = fixed / (fixed + wrong + irrelevant), null when
that is 0; `anchoredShare` and `lineValidShare` over findings whose value is not null (null when none); `deepRound2`
`count` and `share` of the group's submitted jobs (tier deep, round ≥ 2); `stalled` (threads whose last submitted round was actionable and that no prepared round followed, counted in the group of that last job; `needs-human` is not stalled).

## Convergence

Round = last submitted round of the thread + 1. **A repeat prepare is idempotent**: a prepared, unsubmitted job of the same repo, `cwd` root, thread, head **tree** (a snapshot's commit differs per call, its tree does not), diff base, tier, account and `--context` is returned as it is (`reused: true`), nothing is abandoned and no tree is built. Any other prepare of the thread abandons its unsubmitted job (only when a new job is written: a held or skipped prepare leaves a running review alone). The cap is for a fix loop: a prepare after three submitted rounds in a row that ended with an important finding is refused (`needs-human`), except once, for the **verify round**: no important finding of the thread is still open and one of the last round's is disposed `fixed`. That round reads the fix like any other (from the last reviewed head); a clean one covers the range, an important finding in it (new or `stillOpen`) ends the thread, and no fifth round follows. A clean round ends the loop, so a re-review of a settled thread (after a rebase) is not counted. From round 2
the diff starts at the last reviewed head when it is an ancestor of the new head or the two share the base (two
snapshots on one base), else at the base; an uncounted last round (reviewer self or unknown) is never the base. Submit: a reply finding matches a thread finding E by `stillOpen` with E's id,
else by file + class + normalized message, then by E's disposition: `wrong`, `intentional` or `irrelevant` is a dropped
repeat (counted); `open` is kept under E's id with `stillOpen` (`last_job_id` moves); `fixed` is reopened, kept under E's
id with `stillOpen` and E back to `open` in the same transaction. Two reply findings on one E keep the first. No match is
a new finding; a `stillOpen` with an unknown id matches by key or is new. Nits past
REVIEW.md `nits` (default 0) are dropped (counted); a nit of class `security` or `domain` (a broken written rule) is
never dropped by that cap and does not count against it. Code decides `outcome` (`clean` without important, `needs-human` at the third fix-loop round in a row or in the verify round,
else `actionable`), `summary` (counts only), `stepBack` (the reply's, or a fixed default at that round with important left)
and `tier` (the job's). The echoed `files` may leave stat paths out: they are stored in the output as `unreviewed` (the summary says so), `covered` does not count a job for a commit that touches one (`reason: unreviewed`, `unreviewed` names the files), and the next prepare on the thread diffs from that round's diff base, so they are read again with the rest. An unreviewed file does not force a round by itself and never changes `outcome`. An echoed path resolves to the stat.txt path it stands for (a leading `./` or `/` goes; a path that ends exactly one stat.txt path on a `/` boundary stands for it; a path that stat.txt holds stands for itself, so `README.md` is the top-level file when `packages/host/README.md` is also there); an unknown one is ignored, and a finding's file is stored as the path it resolves to. A reply that resolves none of the text files, or only unknown paths, is refused and nothing is written; a binary file (numstat `-	-`) and a file the range deletes whole (`deleted.txt`) may be listed or left out, and a left-out one is never `unreviewed`. A refusal names its first 20 paths and a count of the rest.

## Quota reading and deep cap

No quota ceiling holds a review: the reviewer runs on the caller's own account and account switching is the picker's job.
With `--account`, `prepare` reads the quota port and records on the job `ceiling` (`ok`: a reading; `unknown`: no
reading, or neither window has a value), `quota_five_hour` and `quota_seven_day` in percent (null without a value).
Without an account: `ceiling: unjudged`. `status <jobId>` shows `ceiling`, `quotaFiveHour` and `quotaSevenDay` (null on
jobs older than migration 0019). The deep cap is the only hold: deep jobs per account (no account is its own bucket)
since UTC midnight, not abandoned, the thread's own unsubmitted one excluded, ≥ `AGW_REVIEW_DEEP_CAP` (default 300) →
held. Never downgraded. It is a runaway guard far above the factory's busiest day (112 deep jobs in 24 h, ~73 counted, on
2026-11-16; 60 held leads' ships as a routine hold). The env var is read from the agw host, not the caller's. A deep tier that a `sensitive path` rule forces may pass the cap by half of it (`cap + max(1, cap/2)`), so routine deep reviews do not hold a security-adjacent change. The held reason names the UTC midnight the count resets at and `--account` (another Max account counts apart).

## Coverage

For each first-parent commit `c` of the range: required = `routeRange(c^, c)` (none → nothing needed). Covered by a
submitted job `J` of the repo from the last 30 days when `J.base` ≤ `c^`, `J.head` ≥ `c` or `J.head_tree == c^{tree}`
(a snapshot later committed as is) or `routeRange(J.head, c)` is none or `c` repeats `J`'s change (below), and the
thread's max tier up to `J.round` ≥ required (round 2+ routes only its fix diff), **and** the thread has no open `important` finding (`disposition =
open`; `nit` and `pre-existing` never block). A fixed, wrong, intentional or irrelevant finding is settled and covers
again; a `fixed` one re-reported is reopened by submit. A commit reviewed at its tier but blocked this way is uncovered
with `reason: 'open-important'` and the blocking `findings` ids.

**Why a commit is uncovered.** Every uncovered commit that needs a review carries a `reason`, and the answer a `state`, so a
ship can tell a review that was never recorded from one that does not match. A *related* job is one of the last 30 days
whose `base` ≤ `c^` and whose files include one of the commit's. `no-review`: no related job (a job submitted as `unknown` or `self` is not one: re-submit it with `--reviewer`, never re-run the review). `tier-too-low`: related
jobs, none at the tier `c` needs (`related` names the newest three). `stale`: a related job at the tier exists, but its
head is neither `c`'s tree, nor a descendant of `c`, nor the same patch or replay, nor `c` plus changes that route none
(`related` as above). `open-important`: above. `unreviewed`: a job at the tier exists, but its reply left out files the commit touches (`unreviewed` names them; the next prepare on the thread reads them). `state` is `covered`, `no-review` (every uncovered commit is
`no-review`) or `uncovered`. A range `covered` could not read is not an answer: the call fails (non-zero exit, a
message naming the git or ledger read), never `covered: false`.

**Cost.** `covered` is ledger and git only, and its price is git processes (the host runs it at load 30, and a busy repo
holds more than a thousand jobs in the window). One `git log` yields every commit's parent, tree and subject; one
`git rev-list` yields the commit graph of the range's head and the jobs' bases and heads, from which ancestry, "does the
head exist" and a job's own commits are answered in process (generation numbers cut the walk); REVIEW.md of a revision is
read once. The router runs once per commit, four commits at a time. The tests run cheapest first, each over every eligible
job before the next (tree or history match; patch-id; replay; none or tests-only delta), so a covered commit costs no git process
per job. For a commit no free test covers, what differs between two trees is read in batches (`git diff-tree --stdin`,
200 pairs per process):

- A patch-id is computed only for a reviewed change that names exactly the commit's files.
- `J.head..c` is routed only for a head no modified file disproves: a real content change (whitespace and blank lines
  aside) in a file that needs review (`route.ts` `keepsReview`) and is no test means the delta is neither none nor
  tests-only. That check is one git process per distinct pair of blobs, not per job.

The file sets of reviewed changes are read only for the jobs that can cover the commit (at its tier, no skipped file, a
file in common): one batch per commit, of the changes no earlier commit of the range has read.

**Measures.** Each call sets `agw.review.*` on its request span, a failed one included: `repo_hash` (12 hex of a sha256,
never the name), `commits`, `candidate_jobs`, `git_processes`, and in ms `ledger_ms`, `graph_ms`, `index_ms` and
`examine_ms`. A phase is the wall time in which at least one commit was in it; `graph` and `index` lie inside `examine`,
and a phase the call never entered is absent.

Measured on the live ledger, one stale 38-file commit against 1,341 jobs: 223 s before, 4 s after, the same verdict.

**Patch-id and replay match.** A lead reviews, fixes, rebases on a master that moved and squash-merges, so the merged
commit's tree is never the reviewed tree. Two tests cover that, each against the same *reviewed changes*: `J`'s whole
diff (`J.diff_base..J.head`; a snapshot commit stays in the caller's object store, gone → no match), the cumulative diff
of a multi-round thread up to `J` (from the first round's `diff_base`), and each commit of `J`'s diff (a rebase-merge). A merge commit's change is its first-parent diff,
so a merge remade by `git rebase --rebase-merges` matches; a merge that brings commits `diff_base` already holds (the base
branch merged in) is no reviewed change, as the review never read what it brought.

1. **Patch-id:** `git patch-id --stable` of `c^..c` equals the change's. The id ignores line numbers but not context
   lines, so a rebase keeps it only while the lines around the change stay as they were.
2. **Replay:** `git merge-tree --write-tree --merge-base=<change base> c^ <change head>` prints exactly `c`'s tree.
   Master changing a context line of the change keeps it covered. A conflict is no match, and neither is any line of
   `c` that differs from git's own merge: a conflict resolution, a fix after the last submitted round, an added line
   moved elsewhere. The merge runs only for a change whose context-free patch-id (`--unified=0`) equals `c`'s.

Tier, `J.base` ≤ `c^` and the open-important block apply unchanged. Ids and replays are computed lazily (only after the
cheaper tests failed) and once per change and commit; an empty diff or a failed git call is no match, never an error.
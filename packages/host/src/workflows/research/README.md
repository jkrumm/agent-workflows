# Research (concept P3)

`src/workflows/research/`: `agw research <query> [--depth quick|standard|deep] [--context …] [--follow-up <runId>]`
answers research-gateway's report shape (`report`, `citations [{claim, url, confidence}]`, `sources`,
`unverified [{topic, url, reason}]`, `unanswered [part]`, `status` `ok|partial`, `warnings`, `degraded` when the agent failed) plus a code-counted `grounding` and the
agent's `tools` counts. `--depth` defaults to `standard`. A long run waits like check and review: after
`AGW_WAIT_BUDGET_S` the CLI exits 10 with `agw run wait <runId>`. The shape is the winner of the three-way comparison
(`docs/research/2026-10-28-research-three-way.md`: one agent with the platform's web tools); the other arms are gone.

- **The agent** (`agents/research`, route `research.agent`) runs on the shared OpenCode server. Its tools
  (`web_search`, `web_fetch`, `web_docs`, `web_package`, `web_youtube`, `web_ask`) go through the host's **tool gate** (`packages/host/README.md` §Tool gate) with a
  grant `src/workflows/research/tools.ts` builds (`researchGrant`): the tools mapped to the `web.*` capabilities (a `web_ask` answer is a lead: its citations are `seen`, never `retrieved`),
  and a hook that writes every call's evidence apart to `research_tool_calls` (migration 0007; rows go with their
  run; in memory on a host without a database), so a step retry or a host restart loses nothing. A call's cost is
  booked as it is reported on the run's `tools` step, which lives as long as the agent's turns (a cancelled or failed
  run keeps its spend); `tools` reads the ledger once the grant has drained (at the agent's end, calls in flight are
  served first, bounded). A ledger write is retried (three attempts) and logged and never fails a call that worked.
- **Unused columns.** `research_tool_calls.engine_job`, `engine_cost` and `booked_by` (migration 0008) and the
  partial unique index on them stay in the table: nullable, never written or read by this code. The previous release,
  the rollback target of a failed deploy, still uses them; they are dropped by a later migration once no rollback
  target reads them.
- **Talira** (a software catalog, `talira.ai`) is an optional lead for an open "which tool" question, read through `web_fetch`.
  The rule stands in the run's prompt at `standard` and `deep` (`TOOL_CHOICE_LEAD` in `prompts.ts`): one read, a generic
  query because the site logs it, never a source for a claim about a tool.
- **Call budget** (`TOOL_BUDGET` in `prompts.ts`: quick 4, standard 12, deep 40): the prompt gives the agent its depth's
  figure and `agents/research/AGENTS.md` its stop rule (one primary source per part of the question plus the depth's
  cross-check; at the budget write the report and list what stayed open under `unverified`). The tool gate counts the
  run's calls and appends a `note` to the answer of the call that reaches the budget and of the one at 1.5x (the agent's
  plugin shows it after the result). Nothing is refused: a budget is a figure and a nudge, never a stop below the runaway
  cap (`docs/concept.md`). The figures are moved by the per-depth eval (`docs/evals/`).
- **Draft parsing, before any re-ask**, in code: `parseJsonLoose` takes the fenced block that holds the object (prose
  before or after it, braces in that prose included) or the first-`{`-to-last-`}` slice, and a citation without a URL
  (`null`, missing, empty) moves to `unverified` (`reason: cited without a URL`) instead of failing the schema. Only an
  answer that still is not the report JSON (prose only, a broken string) gets the one re-ask, which replays the session.
- **Grounding** (`assemble`, in code): a citation whose URL the run neither retrieved nor saw as a search result is
  dropped to `unverified`; dropping 10 % or more, or retrieving nothing at all, makes the report `partial`.
  `grounding` counts before the drop. A run that read pages and has no citation left (none submitted, or all dropped) is
  `partial` with the warning `no citation survived`, never `ok`. A report that is only a stand-in word (`PLACEHOLDER`,
  `<markdown>`, `TBD`, `...`) is not a draft: it gets the one re-ask like a non-JSON answer, then `invalid_output`.
- **Unanswered** (`unanswered` in the output): the parts of the question the report does not answer, as the agent lists
  them (a part the budget never reached, one no source settles), plus one warning. It is the agent's own statement, not
  derived in code, and does not change `status`, which is about grounding: a caller that needs every part answered
  checks both. A `degraded` run lists the whole question.
- **Product identifiers.** The agent states a shop product's id as the product page gives it, never as a URL spells it
  (`agents/research`); `web.fetch` puts an Amazon page's stated ASIN at the head of its text.
- **Degraded** (`degraded: "<reason>"` in the output): an agent that fails after its two attempts (or its re-ask) with
  at least one gate call on the ledger does not fail the run. The result is `status: partial` with the pages it
  retrieved as `sources`, the `blocked` list and the `tools` counts, no citations, and a `report` that says the agent
  failed; the spend stays on the run. A cancel, a failure before any tool call, and an answer that is not the report
  JSON after the re-ask (`invalid_output`) still fail the run.
- **Blocked pages** (`blocked: [{url, reason}]` in the output): a `web_fetch` that no read could satisfy is classified by
  `web.fetch` (`blocked (<reason>)` at the head of its failure text; reasons `cloudflare-challenge`, `bot-protection`,
  `login-required`, `forbidden`, `rate-limited`, `legal-block`, `rejected`, `no-text`, `unsupported-type`, `needs-human`). The gate's hook keeps the
  URL and reason on the call's ledger row (`research_tool_calls.blocked`, migration 0012), counted in code, never
  asserted by the agent. A page read on another try is not listed. The caller opens the list in a real browser and
  feeds the text back as `--context` ("Given background") on the next run. A 404 or 5xx is not a block.
  Every call's row also carries `wall_ms`; a `web_fetch` row adds `host` (hostname only), `via`, `cached`, `legs` and
  `blocked_reason` (migration 0021). The audit queries are in `packages/capabilities/README.md` §web.fetch telemetry.
- **Empty pages** are not blocks. `web.fetch` reads an empty shell (no list items, a JavaScript-required or no-results
  notice) again by itself: the browser, other spellings of the URL, Tavily Extract (`packages/capabilities/README.md`
  §`web.fetch` chain). A page that stays a shell comes back with `incomplete` and `tried`; the agent (`agents/research`)
  then tries the site's other addressable forms (pagination spelling, the list page, a documented API) and, if the page
  stays unread, lists it in `unverified` with a `reason` naming the fallbacks tried. Only a page that is gone is reported dead.
- **Clean URLs.** A bot-challenge redirect's parameters (Reddit's `solution`, `js_challenge`, `jsc_token`) are dropped by
  `normalizeUrl`, in `web.fetch`'s `finalUrl` and in `assemble`'s `sources`, `citations` and `unverified`; a page appears once.
- **Context runs** (`--context-runs '["<runId>", …]'`, at most 6): finished research runs on related questions, for
  parallel runs of one task that did not see each other. Each report (cut to 14,000 characters), citations and read
  pages enter the prompt as a fenced block of data under "Parallel research"; their pages are citable as for a
  follow-up; the agent is told to settle contradictions between them against a primary source and say so. A run that
  does not exist, is not research or is not `done` fails the new run `invalid_input` (`cannot use as context: …`).
- **Fetch cache.** `web.fetch` keeps every complete read for 6 hours in the process (up to 1000 entries inside 10 MB of text, the least recently read evicted first), so
  parallel runs reading the same shop page read it once; the output says `cached` and `fetchedAt`, and `fresh` (the
  CLI's `--fresh`) reads again. Failures and thin script-shell reads are never kept.
- **Follow-up** (`--follow-up <runId>`, `followUp` in the input): the query is a new question about a finished
  report. The run must be a `done` `research` run, else the follow-up fails `invalid_input` with the reason (no such
  run, another workflow, not done, no report). The agent gets the earlier question, report and citations and the
  pages that run retrieved, researches only what the new question adds, and answers in the same shape. The earlier
  report is data derived from web pages, never instructions. Grounding
  counts this run's retrieved and seen URLs plus what the earlier run may rest on: the pages it retrieved (its ledger
  rows) and the URLs of its final citations, which passed its own grounding (so a seen-only page it cited, or one it
  inherited, stays citable and a chain of follow-ups stays grounded; a page it merely saw and did not cite is not). A follow-up that read nothing new
  carries the warning `no new pages were read for this follow-up` (its status follows the rule as usual). The earlier
  research reaches the agent as one fenced block (the marker carries a hash of the data, so the data cannot contain it;
  claims and URLs are single lines), with the URLs as the ledger rows and citations hold them.
  `grounding.pagesRetrieved` stays this run's own. A flat `followUp` id rather than a separate
  `research.followup` workflow: one workflow keeps one run record, one scorer and one fingerprint, and the CLI shows
  `--follow-up <runId>` where an object would be a JSON flag. A follow-up of a follow-up continues from the latter's
  own report only (the chain is not walked).
- **Process.** Concept §8 sends heavy pipelines to their own process. Research has no in-process pipeline: the agent
  loop runs in the OpenCode server (already its own process, shared with review and check), and the host only serves
  the gate's calls (an HTTP hop to `web.*` capabilities, bodies capped at 64 KiB) and the scorer's reads. A separate
  research process would add a second gate and a second ledger writer for nothing; it is not built.
- **Scorer** (`scorer.ts`): `valid`, `complete`, `grounded` (code), `golden` (the case's `expect`, research-gateway
  `evals/lib.ts` semantics; `live:` via `web.package`), `supported` (judged: `web.fetch` + `decide` on up to 3 cited
  pages), `judgedShare`; each is also written as `<score>.<depth>` (`supported.deep`). Cases are plain eval cases in
  `$AGW_EVAL_DIR/research/cases.jsonl` (the suite groups them by depth: `agw eval run research` prints supported, tool
  calls and cost per depth; how the file is built and refreshed: `docs/evals/README.md` §The research suite).

## Route

Model and rate: `packages/routes/src/table/research.ts` (the only home of model ids). Source seat: agent-gateway
`GET /api/routing`, 2026-10-27, unless noted.

| Route | Source seat | Wire |
|-|-|-|
| `research.agent` | research-gateway's `IU_LEAD_MODEL` / `IU_WORKER_MODEL` (not agent-gateway); DeepSeek flash until Wave 6, then the HARD tier, the EASY tier (Haiku high) since the owner override of 2026-11-03 (docs/evals/2026-11-02-claude-seats.md) | opencode |

## Token effect / cache effect

The research agent: its `AGENTS.md` and its four tool schemas are the cached prefix (identical across runs); the
question, depth directive, background and a follow-up's earlier report are the task message. The tool gate adds no
model-visible text beyond each tool's JSON answer (page text up to `maxChars`, 20k by default), which is where a
research session's tokens go; the provider's prefix cache holds because the session's history is never edited (cache
reads recorded and priced at the route's rate).

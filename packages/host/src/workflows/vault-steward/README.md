# vault-steward

The vault audit's drift findings turned into patches, weekly, with no question to anyone. `agw vault-steward` is a dry
run that prints each page's diff; `agw vault-steward --commit` writes through the vault write port (`brain.write`).
`--commit` reaches the workflow as its `write` input (`x-cli.commitField`), so the command is not refused without it.

## A run

1. `make vault-audit` in the vault checkout (`AGW_BRAIN_DIR`; the target is in the brain repo's Makefile, not this one). Findings on pages outside the `knowledge` class, `retire-due`
   findings and findings on the diary and the person notes (`PRIVATE_VAULT_PREFIXES`) are skipped.
2. `steward.cluster` (route `cheap.extract`) groups and orders the pages. Pages with a `history`, `status` or `repeat`
   finding come first, so pages a single rewrite cannot settle (`length`, `tree`) never starve them. At most 10 pages.
3. Per page, `steward.patch` (route `prose.write`) returns the whole corrected page; the blob sha of the page as read is
   kept. A page with `history`, `status` or `repeat` findings is asked for those only, so an unfixable `length` finding
   beside them does not stop the fix.
4. The gates. A page that fails one is dropped and named:
   - the page gate (`gate.ts`): 75 to 110 % of the original's size, no fence, URL, link target or wikilink lost or
     added, frontmatter kept byte for byte (a `tree` finding may change it, never `drift-ok`);
     The prose keep gate (`prose/gate.ts`) closes it: format kept, no lint rule worse; and no number but a date is lost;
   - the vault's lint on a scratch copy of the vault: no error, at least one of the asked findings gone, no new one.

   The `prose-polish` workflow is not run: on the real vault it rewrote the whole page for a one-line fix and dropped
   facts, and nobody reviews these commits. What is written is the writer's page.
5. Before writing, a run waits (at most 2 h) for last week's patches to leave the port's 7-day cap window.
6. `brain.write` with `--expect-hash` and the message `vault: patch <page> (<checks>)`. A refusal (changed page, weekly
   patch cap, lock, lint) counts as `port-refused`.

Each page is a child run (`vault-steward-page`, three at a time), so a failed model call drops that page only; the writes
are one step after them, in order.

No page is created: a finding on a path with no readable page is dropped.

The report ends with one digest line: `vault-steward: patched N, dropped M, port-refused K`, with
` (dry run, nothing written)` on a dry run, where `patched` counts the pages that passed every gate.

## Schedule

`make vault-steward-setup` installs `com.jkrumm.agent-workflows-vault-steward` (Sunday 05:00, under `jobrun`, with
`--commit`) and makes a dry run; `make vault-steward-teardown` removes it. Log: `~/Library/Logs/agent-workflows-vault-steward.log`.
A wrong patch is one `git revert` in the vault.

## Eval

`eval/cases.jsonl` holds 4 cases of synthetic pages (`agw eval run vault-steward`). The eval-only `fixture` input
replaces the vault and is never written; its lint passes everything, so the score is the writer's and the page gate's.

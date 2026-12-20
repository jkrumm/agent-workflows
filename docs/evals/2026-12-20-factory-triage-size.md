# factory.triage size eval on EASY (2026-12-20)

**Decision: `factory.triage` stays on `EASY` (Haiku high).** The size eval passes 21 of 22 cases; the one miss is a label question, not a clearly worse tier (see below). The owner decides a tier change.

## What changed

The answer dropped `after` and `checkpoint` (nothing downstream read them; `after` was `[]` in every settle run of the 7 days to 2026-12-20). The eval now scores `size` (exact) and `valid`, and each case carries a reference `size` (`small`, `medium` or `large`). Scorer `2026-12-20.1`, step `triage-2`, workflow `2026-12-20.1`.

## Run

`agw eval run factory-triage --yes` on the deployed build `0598eb34d3e1` (route `factory.triage` = `EASY`, unchanged). One repetition over the 22 public placeholder cases.

| | |
|-|-|
| Run | `01a2937e-9fb7-70af-8aa3-30b0073057e1` |
| Fingerprint | `af0d42d2a6a32355f22a6cf1488cab48327b6ace968fa9d30d8b640ac85596ab` |
| Size, exact | 21 of 22 (0.95) |
| Valid | 22 of 22 |
| Errors | 0 |
| Cost | $0.0064 total, $0.00029 a call |

## The miss

`new-dependency` ("Adopt a workflow engine for the nightly jobs", "a session or more of work"): reference `medium`, answer `large`. The answer cited the prompt's rule "when two sizes fit, take the larger", which the same change added. The case text fits both sizes; the reference was my judgement and is the weaker point of this eval, not the model's reading of the rules.

## Reading

- The label set is mine, judged from each case's text, and was not checked by a second reader. A 22-case set with one repetition moves by a case or two per run; the 0.95 is inside that noise.
- The EASY tier is not clearly worse on size than the scorer needs: the owner's condition for a tier change is not met, so the route stays.
- Not compared with the 2026-12-08 note: that run scored `checkpoint`, a different question.

## Live check

After the deploy, one settle call (`agw factory-triage`, a placeholder Issue) answered `{amend, settled, kind, size, reason}` with `size: small` and no `after` or `checkpoint` (run `01a2937f-3166-7378-8730-4649242069fa`).

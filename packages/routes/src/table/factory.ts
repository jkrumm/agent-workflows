import type { RouteEntry } from '../schema.ts'
import { EASY, HARD } from './_shared.ts'

const routes = {
  // The factory's judges read the case file (factory-case.ts) and move to HARD, the tier that judges (owner direction
  // 2026-11-21: "those agw flows should be very enabled and have all at hand to do good decisions"). Volumes are production
  // runs of the 7 days to 2026-11-21 (agw.runs, purpose not eval); a HARD call costs about 20 times an EASY one before the
  // case file adds its input.
  // Software-factory's steward: what ends a stalled Issue's stall when the factory's own rules do not say (wake, requeue,
  // backoff, drop, an errand or none; never a question for the owner): an agent step (agents/factory-steward) with a shell
  // over the repo's checkout and the lead's worktree, the factory's read verbs and the telemetry reads. 81 calls a week as
  // one tool-free call. Eval: `factory-steward`, 17 cases (they name no directories).
  'factory.steward': { wire: 'opencode', ...HARD.agent },
  // Software-factory's triage: amend-or-new when the deterministic match is unsure, and the `after` edges of a new Issue.
  // The busiest judge: 2,006 calls a week at the 2026-11-21 volume. Eval `factory-triage`, 22 cases, 2026-12-08
  // (docs/evals/2026-12-08-factory-triage-case-file.md): EASY passed 22 of 22, HARD 22 of 22; EASY costs about $0.0004 a call
  // against $0.005 on HARD, so the judge is back on EASY.
  'factory.triage': { wire: 'anthropic', ...EASY.call },
  // Software-factory's Judge screening of held signals: promote, dismiss or leave (on a last look promote or dismiss).
  // 2 calls a week. Eval: `factory-screen`, 14 cases.
  'factory.screen': { wire: 'anthropic', ...HARD.call },
  // Software-factory's screening of an Errand (a lead's "I need the owner's hands") before the owner is paged: pass or
  // turn_away: an agent step (agents/factory-errand) with a shell that tries the other way, as far as a read goes, before it
  // names it. 101 calls a week as one tool-free call. Eval: `factory-errand`, 22 cases (they name no directories).
  'factory.errand': { wire: 'opencode', ...HARD.agent },
  // Software-factory's daily look at an open request with no `check` command: still needed, not needed (closed only with a reason)
  // or unsure. Evidence is the same source's other requests of 14 days; the guard turns a not_needed without evidence into unsure.
  // Stays EASY: the guard makes the cheap direction the safe one. 1 call a week. Eval: `factory-errand-needed`, 14 cases.
  'factory.errandneeded': { wire: 'anthropic', ...EASY.call },
  // Software-factory's plan steward (agents/factory-plan): an agent step with a shell and read tools in the project's checkout
  // and the factory's read verbs, called when work in one project stops moving; it answers typed plan changes with proofs.
  // It weighs Issues, and a wrong answer costs a lead hours; it is called a few times a day, so it runs HARD at effort high
  // (owner, 1 December 2026; guard.test.ts names the override). No eval suite yet.
  'factory.plan': { wire: 'opencode', ...HARD.agent, effort: 'high' },
  // Software-factory's hygiene loop: an agent step with read-only tools (read, glob, grep) over a checkout; it reads several
  // files and judges text, so the default agent tier. Eval: `factory-hygiene`, 3 cases (docs/evals/2026-11-16-factory-decision-suites.md); the guard bounds what it can say.
  'factory.hygiene': { wire: 'opencode', ...EASY.agent },
  // Software-factory's telemetry review (agents/telemetry-review): an agent step with read-only file tools over a checkout and
  // three ClickStack reads, judging what a bundle of telemetry means (a rise joined to a commit, a missing alert, a KPI nobody
  // reads). It runs weekly and after a ship, and a wrong finding costs a lead hours, so HARD at effort high like factory.plan
  // (the plan's, from the lens run's "Sonnet high"; guard.test.ts names the override). Eval: row ag-tr-agw-eval.
  'factory.telemetry': { wire: 'opencode', ...HARD.agent, effort: 'high' },
  // Software-factory's throughput judge (agents/factory-throughput): an agent step with a shell over the packet's checkouts,
  // the factory's read verbs and the telemetry reads, finding the one code path behind several costs. It runs nightly and
  // after a rollout and a wrong item costs a lead hours, so HARD at effort high like factory.plan (the plan's;
  // guard.test.ts names the override). No eval suite until a month of answers exists.
  'factory.throughput': { wire: 'opencode', ...HARD.agent, effort: 'high' },
} satisfies Record<string, RouteEntry>

export default routes

declare module '../schema.ts' {
  interface RouteTable extends Record<keyof typeof routes, true> {}
}

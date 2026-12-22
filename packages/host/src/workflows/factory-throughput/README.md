# factory-throughput

The Throughput Engineer's judgment. software-factory's nightly throughput pass ranks costs in code; this workflow looks for
what the ranking cannot see (one code path behind several costs, a shipped improvement whose figure did not move) and
answers typed items. The factory builds the packet, agw judges, the factory files: nothing here writes anything.

```
echo '{"at":"2026-12-08T03:00:00Z","repos":[{"repo":"example-app","checkout":"/path/to/example-app"}],"candidates":[{"repo":"example-app","subject":"check","figure":{"kpi":"failed_run_minutes","value":42,"unit":"slot-minutes/day"}}]}' | agw factory-throughput
```

| | |
|-|-|
| Input (stdin JSON) | `{at, since?, repos[{repo, checkout}], candidates[], failingTests[], steps[], improvements[], deploys[], owner?}` (`schema.ts` is the shape); the HTTP body is `{"packet": {…}}`. Every list may be left out. `owner` is `{idleSessions[{label, ageDays, footprintMib}], leadFootprintMib, classMib?}`: the owner's own interactive sessions the factory counts as idle |
| Output | `{items[≤5], dropped[{kind, repo, title, why}], reason}`; an item is `{kind, repo, title, facts, figure{kpi, before, target, unit, direction}, cites[]}`, `kind` one of `file`, `next-lever`, `revert-ask`, `mute-finder`, `owner-report` |
| Shape | one agent step (`judge`, agent `agents/factory-throughput`, route `factory.throughput`), one retry (`judge-retry`) on an answer of the wrong shape, a `paths` step |
| Cost | the caller sets `--max-cost-usd` |

## Decisions

- **Read-only.** A shell over the packet's checkouts (`rg`, `git log`), the factory's read verbs (`FACTORY_READ_TOKEN`,
  which does not reach `read throughput`: the packet carries those figures) and
  `hdx_tools`/`hdx_query` through the tool gate, in the `read` sandbox of `factory-steward`.
- **Code guard** (`guard.ts`). The repo is one the packet lists; `kpi`, `unit` and `before` are one figure of the packet (an
  improvement gives its `before` and its `after`); the target lies in the direction; there is a cite and every cite holds: a
  factory read command, or a file (and line) of the item's repo checkout. A read command is matched by its verb, never run.
- **`owner-report` is a report, never work.** It stands once, only when the packet's idle sessions would admit a lead, and
  code writes its title, text, figure and cite from the packet: the agent only says that it pays. The caller shows it to the
  owner and files no Issue for it; nothing closes a session.

## Route

`factory.throughput` (`packages/routes/src/table/factory.ts`): the `EXPERT` tier's agent seat (Opus at effort `low`).

No eval suite yet: one comes once a month of answers exists.

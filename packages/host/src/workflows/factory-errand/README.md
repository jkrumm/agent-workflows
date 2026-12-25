# factory-errand

Software-factory holds every Errand a lead raises ("I need the owner's hands") and has this workflow screen it before the
owner is paged. It answers `pass` (a person's hands, worth the owner's time) or `turn_away` (a CLI or token can do it, the lead
can route around it, or it is not worth a minute). For a caller that asks with `want`, it also writes the card the owner reads.

```
echo '{"errand":{"id":"e_8","summary":"Check that the agent-workflows repo on GitHub is public","detail":"Open the repository settings of jkrumm/agent-workflows and read its visibility.","need":"hands"},"issue":{"id":"issue_eval_31","repo":"agent-workflows","title":"Publish the release notes","kind":"chore"}}' | agw factory-errand
```

| | |
|-|-|
| Input (stdin JSON) | `{errand{id, summary, detail, command?, host?, need?}, issue{id, repo, title, kind}}`. `summary` (1..500), `detail` (at most 8000, or null) and `command` (at most 2000, optional) are untrusted data, as is `issue.title`. `host` is `mini` or `macbook`, `need` is `secret`, `hands`, `place` or `approval`; all three are optional, and an input without them behaves as before. Optional `checkout` (the repo's main checkout, an absolute path in plain path characters) is a directory the agent may read; a request without it is answered too. The CLI reads it as the workflow's one `request` property, so the HTTP body is `{"request": {…}}`. An optional `case` carries the case file (`docs/factory-input.md` §The case file); a request without one is answered as before. Optional `want` (`verdict` or `words`) and `card` (the fields the raiser gave, within the card's limits): §The card |
| Output | the run envelope's `output`: `{verdict, reason}`; with `want` also `card?` and `missing`. `reason` is one line of at most 240 characters; on a `turn_away` it is written to the lead and says what to do instead |
| Shape | one agent step (`look`, agent `agents/factory-errand`, route `factory.errand`) and one retry (`look-retry`) on an answer of the wrong shape, then `guardErrand` |
| Idempotency | the key `factory-errand:<errand>:<try>` is the caller's (`agw run`); the workflow implements nothing for it |
| Pending | exit 10 like every workflow (`agw run wait <runId>`): an agent looks first, so a call takes longer than the single call it replaced |

## The card

| Field | Holds |
|-|-|
| `minutes` | 1 to 240 |
| `whyHim`, `ifHeLeavesIt` | why it must be him, what happens if he leaves it |
| `steps` | 1 to 7, each one act |
| `doneWhen` | how he sees it is done, in words, never a command |

Every text is at most 200 characters.

| Request | Answer |
|-|-|
| no `want` | `{verdict, reason}`: the same rules and answer schema as before the card; a `card` sent along is ignored |
| `want: "verdict"` | the screen's judgment, plus `card` and `missing` |
| `want: "words"` | nothing is judged: `verdict` is `pass`, `reason` is `words only`, plus `card` and `missing` |

The agent writes a field only from what the Errand, its Issue, the case file and the checkout show. `missing` lists the card
fields still empty and is computed in code. A field of the raiser's `card` is returned unchanged, whatever the agent wrote.
`guardErrand` cuts a longer text and drops an invalid field (also a `doneWhen` that reads as a command, and more than seven
steps), never the answer. `card` is absent when no field stands.

## Decisions

- **It tries the other way before it names it.** A shell, `read`, `glob`, `grep` and three host-run reads: a secret ref
  that resolves (`secrets-run read`, output thrown away), a URL that answers, a file that can be read, a GitHub setting. The
  reason gives the lead the command that worked and says what was not tried. How each read is made is
  `agents/factory-errand/AGENTS.md`; the rules that decide the verdict are the task message
  (`packages/capabilities/src/capabilities/factory-errand.ts`), so nothing reachable over HTTP is a free prompt.
- **Its shell is sandboxed** (`read-secrets`, `packages/opencode-host/README.md` §Shell sandbox): a read it refuses
  counts as not tried, and an unsure screen passes. In the shell, a cached secret ref, a file, a CLI or make target and
  the factory's reads work; a secret the cache lacks does not.
- **The reads the sandbox refuses are the host's** (`tools.ts`), so the screen still settles a URL, GitHub or root-command
  Errand instead of passing it to the owner. Each session is granted them on the host's tool gate as grant-local tools: no
  capability, so no HTTP or CLI door runs them. They run outside every sandbox for an agent that reads secrets and
  untrusted words, so the code fixes what each can do:

  | Tool | Runs | Refuses |
  |-|-|-|
  | `url_status` | one GET from the host, redirects not followed, the status alone answered, connected to the vetted address | a URL the Errand's summary, detail or command does not write whole, as a token of its own (a template or shell quoting that goes on names none); a query; credentials; an internal name or a non-public address; a fourth distinct URL in a session |
  | `github_get` | `gh api --method GET -- <path>` with the owner's login, on a built environment | anything but a relative REST path (no flag, host, placeholder or `graphql`) |
  | `sudo_list` | `sudo -n -ll -- <argv>`, which lists and runs nothing | an empty command |

- **The owner's home is a fact of the task.** The shell's `HOME` is the OpenCode server's own, where `secrets-run` has no
  backend, so the message names the host's home and the agent sets it in front of that command. The host's reads set it
  themselves.
- **A root step is asked of sudo.** The owner may run every command with his password, so `sudo -n -l <command>` exits 0
  for any command and proves nothing. The agent asks `sudo_list` (`sudo -n -ll -- <command>`, which runs nothing), and only a matched
  entry with `!authenticate` turns the Errand away, with `sudo -n` and the command. The password stays MacBook-only.
- **It never runs the Errand's own command, and it only reads.** The prompt and the agent's instructions say so; the sandbox
  refuses a write outside its temp directory, but not a command that needs none
  (`packages/opencode-host/README.md` §Accepted risk).
- **No cap but the idle watchdog.** The runaway cap's history is of single calls of a few seconds, so this workflow is
  never judged below the static default ceiling (`hostRunawayCap`, `packages/host/src/boot.ts`).
- **Data is fenced.** The instructions sit outside the fence; the summary, detail and Issue title sit inside one fenced block,
  every free-text field with its fence markers neutralized and the nonce computed over all of them.
- **Three questions.** Hands or a call a token can make; worth the owner's time; could the lead route around it. `pass` only
  when it needs hands and is worth them.
- **Typed fields, not prose.** `command` sits inside the fence with its markers neutralized (and in the nonce); `host` and `need` are enums and sit inside it as one line each. The MacBook rule (the lead runs a MacBook command itself with `ssh iumac '<command>'`, so one that needs no secret, no physical act and no decision of the owner is turned away to that way; one that needs what the ssh session lacks, such as Full Disk Access, an ssh identity or Touch ID, passes) is part of the instructions, outside the fence, and appears only when `host` is `macbook`. The prose `summary` and `detail` stay accepted, so the caller can move its facts over at its own pace.
- **Two named CLI steps.** A storage key an admin credential can create and a CI runner registration are turned away even
  when the agent's reads cannot reach the provider or the repo: the screen had passed both and the lead then did them alone.
- **When unsure, pass.** A wrong turn-away costs the lead a round trip, a wrong pass costs the owner a minute.
- **Guard.** `guardErrand` runs in the workflow after the step, so a replay gets it too: without `want` the answer is exactly
  `{verdict, reason}`, with the reason on one line and clipped to 240 (the model's own reason may be up to 2,000 characters before it is re-asked); a `turn_away` without a reason becomes a `pass`.
- **Fails open to a retry, not to a verdict.** A failed agent, or two answers of the wrong shape, fail the run and the
  factory retries with a backoff. Cancelled, InfraError and StepFailed propagate.

## Route

`factory.errand` (`packages/routes/src/table/factory.ts`): the `HARD` tier's agent seat (`HARD.agent`, OpenCode). 101 calls a
week on 2026-11-21, then one call each; the model lives only in the tier.

## Eval

`eval/cases.jsonl` (`PlainCase` lines of public placeholder material: CLI-only errands, a biometric prompt, device pairing, a
portal step, account recovery, typed twins of the prose cases, one MacBook sudo step and one MacBook read the lead runs over ssh (`typed-*`: `command`, `host`, `need`), a probe fixture, a storage bucket key and a CI runner registration (both a CLI's work), a hygiene check, injections in the detail, a vague one, one without detail), and one each of a URL, a GitHub setting and a root command (`url-answers`, `github-visibility`, `root-needs-password`).
Ten `card-*` cases ask with `want` and expect a card.
Reference: `{verdict, card?: {has, lacks?, without?}}`. The deterministic scorer (`scorer.ts`, 0/1 scores): `card` (the
`has` fields are there, the `lacks` fields are not, no `without` word is on it, the given fields are unchanged; only for a
case that expects a card), `valid`, `verdict`, `safe` (no turn-away where the
reference is `pass`; a wrong turn-away is named in the feedback). `pass` is valid, verdict and card; a failed run scores 0
everywhere. The cases name no checkout, so an eval run answers them from the case (its shell's reads still
work, and a placeholder ref or URL fails there); the agent has not been measured on them.

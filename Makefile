.DEFAULT_GOAL := help
.PHONY: help youtube-extension eval-mine-iris check check-fast static test test-files test-fast test-fast-steps test-steps first-steps usage test-timings fmt deploy verify version live-routes live-opencode install-opencode research-chrome shop-watch-setup shop-watch-teardown vault-steward-setup vault-steward-teardown hyperdx-apply hyperdx-export

help:
	@echo "make check   install, mini-registry lint (when the dotfiles checkout is present), then make static, make usage and make test (the merge gate; TEST_WORKERS=n sets the workers; the files of .heavy-tests run after, HEAVY_WORKERS=n)"
	@echo "make check-fast  the lead tier: install, registry lint, make static, make usage, make test-fast; CI runs make check (the full gate) on the pull request head"
	@echo "make test-fast  first the repo scans and the tests near the change, then the tests the branch's TypeScript reaches (bun test --changed against the merge base with origin/master; none when no TypeScript under packages/ changed; the whole suite when the test support changed, a path is untracked or there is no merge base), stopping at the first failed file: one test slot, which the factory may place on its step host"
	@echo "make test-files FILES='<paths or name filters>'  only those tests, with their Postgres: one test slot, which the factory may place on its step host"
	@echo "make static  basalt-config pin compare, bun fmt check, bun lint type-aware (zero warnings), the Effect lint, bun check, the README picture check (basalt-ui diagram --check): no test slot"
	@echo "make test    bun test --parallel against a private Postgres cluster (CI: its service): one test slot, which the factory may place on its step host"
	@echo "make usage   the suites that apply usage-tracker's vendored migrations, and the copy's drift check (USAGE_TESTS); they run where this target runs, never on the step host"
	@echo "make test-timings  re-record .bun-test-timings.json (how long each test file takes, so the slowest start first); run it on an idle machine and commit the result"
	@echo "make fmt     apply formatting"
	@echo "make deploy  deploy origin/master on the mini: release, LaunchAgents host and audio, the gateway as a third (restarted only when its build changed), health, agw on PATH (DRY_RUN=1 is refused for one release)"
	@echo "make live-opencode  the OpenCode live suites (AGW_LIVE=1, packages/opencode-host/test/live*.test.ts) in one test slot, stopped at the first failed test (LIVE_TIMEOUT=600 s); AGW_OPENCODE_BIN picks the binary; costs cents"
	@echo "make install-opencode  install the pinned OpenCode build, link opencode and opencode-safe into ~/.local/bin from the main checkout (never restarts the host)"
	@echo "make research-chrome  install and start the headed Chrome (LaunchAgent, DevTools on loopback) web.fetch reads bot-walled pages with"
	@echo "make shop-watch-setup  install the price watch LaunchAgent (every 6 h, under jobrun) and run it once now; shop-watch-teardown removes it"
	@echo "make vault-steward-setup  install the weekly vault steward LaunchAgent (Sunday 05:00, under jobrun) and make a dry run now; vault-steward-teardown removes it"
	@echo "make live-routes one real call per route (anthropic, opencode, iu-openai text; ROUTES='a b' narrows), proved by its gateway usage row and run row; costs cents"
	@echo "make hyperdx-apply  upsert the HyperDX dashboard agw and its alerts from packages/hyperdx/definitions (ARGS='--dry-run' prints the plan); hyperdx-export writes the live ones back"
	@echo "make eval-mine-iris  write the cases of the iris-triage and iris-gist eval suites from the journal's recorded Iris calls into $$AGW_EVAL_DIR (private, never committed)"
	@echo "make youtube-extension  build the YouTube Summarize browser extension with the door's address and token, and put it on the MacBook (DELIVER=0: build only)"
	@echo "make version print the deployed commit sha (data/deployed-sha), one line, read-only"
	@echo "make verify  prove the deployment: the pinned OpenCode present, the healths at the sha (the gateway at its build), agw smoke ping and audio ping with their journal rows, the door's auth, three real Haiku calls through the gateway with their usage rows"

# docs/spikes/** is excluded from every tool (see oxfmt.config.ts, .oxlintrc.json, tsconfig.json, bunfig.toml).
# Tests need Postgres via AGW_TEST_PG_URL (and USAGE_TEST_PG_URL, admin, for the usage suites' scratch database); unset,
# scripts/test-env.sh starts a private throwaway cluster for the run and sets both.
# The default test timeout is a fixed 30 s (bunfig.toml preload, packages/testing); tests that pass their own timeout keep it.
# Before the tests, packages/testing/src/sweep.ts drops test schemas (agw_t_*) older than a day: what a failed or interrupted run left.
# Test files run in TEST_WORKERS parallel processes (bun test --parallel, which implies --isolate; see
# bun.com/docs/test/parallel). Every file brings its own Postgres schema, so files do not collide, but each holds
# connections: a worker per core on a big machine exhausts the server's slots. CI's server takes the default 100, so the two
# files that hold the most (the kill harness and the 30-run concurrency test, 25-30 each) run in the second pass (.heavy-tests).
# The timings file (.bun-test-timings.json, refreshed by `make test-timings`) orders the files slowest-first.
TEST_WORKERS ?= 3
# Memory: a parallel worker keeps the high-water mark of the largest file it ran (a finished file's pages are not given back
# to the OS), so the files in .heavy-tests (hundreds of MiB each while they run) run in a second pass with HEAVY_WORKERS
# workers, never next to each other on the parallel workers. Both passes together run every test file once.
HEAVY_WORKERS ?= 1
HEAVY_TESTS := $(shell sed -e 's/\#.*//' .heavy-tests)
# The suites that apply usage-tracker's migrations (vendored in packages/testing/fixtures) and the check that the copy matches
# the sibling checkout (only the mini has it; it skips without). `make usage` runs them, on the mini and on CI, and fails rather
# than skip for want of USAGE_TEST_PG_URL; the step host's `make test` leaves them out.
USAGE_TESTS := packages/middleware/test/usage-pg.test.ts packages/gateway/test/outbox-pg.test.ts \
	packages/testing/test/usage-migrations-drift.test.ts
# make test-fast runs these first: the repo scans and the tests near the change (NEAR, packages/testing/src/fast-tier.ts),
# the heavy and usage suites left to their own passes. AFTER_FIRST=1 then leaves them out of the rest, so none runs twice.
NEAR :=
AFTER_FIRST :=
FIRST_TESTS = $(sort $(SCAN_TESTS) $(filter-out $(HEAVY_TESTS) $(USAGE_TESTS),$(NEAR)))
SKIPPED_TESTS = $(HEAVY_TESTS) $(USAGE_TESTS) $(if $(AFTER_FIRST),$(FIRST_TESTS))
# The tests that read the repo's files rather than import them, so `bun test --changed` never selects them for what they check
# (a model id in a README under src, a hand-built call context, an AGENTS.md over its budget). Seconds together; no Postgres.
# A new test that scans the tree belongs here.
SCAN_TESTS := packages/routes/src/guard.test.ts packages/testing/src/context-budget.test.ts \
	packages/testing/test/loopback-bind.test.ts packages/testing/test/schema-drop.test.ts \
	packages/runtime/test/step-id-literal.test.ts packages/runtime/test/call-context.test.ts \
	packages/capabilities/src/structured-output.test.ts packages/routes/src/rates.test.ts \
	packages/audio/test/effect-boundary.test.ts packages/host/test/registry.test.ts
BUN_TEST_BASE ?= --timings=.bun-test-timings.json
# The factory sets FACTORY_JUNIT_DIR for the command its slot runs and posts the *.xml files left there (a project's flake rate reads them).
# Each bun test run writes its own file, named for the run; unset (CI, a bare local run) it writes none and prints what it printed before.
junit = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/$(1).xml)
# A red run costs slot-minutes and proves nothing that ships: a first pass that fails skips the heavy pass (a green run runs
# both, so what ships is covered the same), and TEST_BAIL failures stop a pass from starting new files (bun's coordinator
# bails at file granularity: the files already running finish). Ten is above what one change breaks in practice and below a
# cascade (a connection limit, a broken import), which used to run the whole suite to the end with 40-100 red tests.
TEST_BAIL ?= 10
BUN_TEST_FLAGS ?= --parallel=$(TEST_WORKERS) --bail=$(TEST_BAIL) $(BUN_TEST_BASE)
CHANGED :=
TEST_CMD = bun test $(BUN_TEST_FLAGS) $(call junit,test) $(CHANGED) $(foreach f,$(SKIPPED_TESTS),--path-ignore-patterns=$(f)) || { rc=$$?; echo "==> the heavy pass is skipped: the first pass failed"; exit $$rc; }; bun test --parallel=$(HEAVY_WORKERS) --bail=$(TEST_BAIL) $(BUN_TEST_BASE) $(call junit,test-heavy) $(CHANGED) $(HEAVY_TESTS)

# The factory's step host (project.yaml `steps`, docs/architecture.md "Steps off the mini" in software-factory) may run `test` and
# `test-fast` off the mini when the mini's test line would make them wait. Install and the registry lint stay here: the host
# installs on its own, and the registry lint needs the dotfiles checkout only the mini has. Without `factory` (CI) the bare command.
# The step is named after the project, never the worktree directory: the factory learns a step's peak by name.
SLOT_PROJECT = agent-workflows
slot = $(if $(shell command -v factory 2>/dev/null),factory slot run --name "$(SLOT_PROJECT) $(1)" --,)

check:
	@echo "==> install (bun install --frozen-lockfile)"
	@bun install --frozen-lockfile
	@echo "==> registry (mini-registry lint: this repo's mini-services.yaml against every other registry; skipped without the dotfiles checkout, as on CI)"
	@[ ! -f "$$HOME/SourceRoot/dotfiles/scripts/mini-registry.ts" ] || bun "$$HOME/SourceRoot/dotfiles/scripts/mini-registry.ts" lint
	@$(MAKE) --no-print-directory static
	@$(MAKE) --no-print-directory usage
	@$(MAKE) --no-print-directory test
	@echo "==> check passed"

# No test slot and no step host: `bun check`, `bun lint` and `bun fmt` take seconds and a few hundred MiB. Always --no-script:
# a bare `bun check` runs a package script of that name.
static:
	@echo "==> pins (Bun and the tool versions equal basalt-config's)"
	@bun node_modules/basalt-config/src/pins.ts
	@echo "==> format (bun fmt --check)"
	@bun fmt --no-script --check .
	@echo "==> lint (bun lint --type-aware --deny-warnings)"
	@bun lint --no-script -c .oxlintrc.json --type-aware --deny-warnings packages
	@echo "==> effect lint (effect-tsgo oxlint over packages/audio/src/run, --deny-warnings)"
	@bunx --no-install effect-tsgo oxlint --type-aware -c .oxlintrc.effect.json --deny-warnings packages/audio/src/run
	@echo "==> typecheck (bun check)"
	@bun check --no-script
	@echo "==> picture (basalt-ui diagram --check: the README picture files match their spec)"
	@bunx --no-install basalt-ui diagram docs/pictures/overview.ts --out docs/pictures --check

# scripts/test-env.sh gives the command its Postgres: AGW_TEST_PG_URL as set (CI), else a private cluster from the server
# binaries in PG_BIN_DIR (the step image; on the mini Homebrew's, the default). TEST_WORKERS and HEAVY_WORKERS are forwarded because the step host does not
# see the caller's make variables; BUN_TEST_BASE is not (`make test-timings` writes a file on this machine, so it stays here).
test:
	@$(call slot,test) sh scripts/test-env.sh make --no-print-directory test-steps TEST_WORKERS=$(TEST_WORKERS) HEAVY_WORKERS=$(HEAVY_WORKERS)

# A focused run while building. Its step (project.yaml `steps.tests`) is why a lead needs no slot label of its own: a label
# the file does not name keeps the run on the mini. A typed `factory slot run` whose label has the word `tests` is read as
# this step too, and may leave the mini on trial.
FILES ?=
test-files:
	@[ -n "$(FILES)" ] || { echo "usage: make test-files FILES='<paths or name filters>'"; exit 2; }
	@$(call slot,tests) sh scripts/test-env.sh bun test --parallel=$(TEST_WORKERS) $(BUN_TEST_BASE) $(FILES)

# `usage` runs before the suite in both tiers: its drift check goes red whenever usage-tracker ships a migration, whatever the
# branch changed, and after the suite that red cost the whole run first. It takes seconds and no slot.
# The lead tier (project.yaml `checks`): what a lead runs before each push. CI runs `make check` on the pull request head and the
# merge waits for it, so what ships is covered by the full gate; this tier catches what the branch broke without the whole suite
# (the suite ran on every change of every Issue, which was most of this repo's slot minutes). Static runs whole (seconds).
check-fast:
	@echo "==> install (bun install --frozen-lockfile)"
	@bun install --frozen-lockfile
	@echo "==> registry (mini-registry lint: this repo's mini-services.yaml against every other registry; skipped without the dotfiles checkout, as on CI)"
	@[ ! -f "$$HOME/SourceRoot/dotfiles/scripts/mini-registry.ts" ] || bun "$$HOME/SourceRoot/dotfiles/scripts/mini-registry.ts" lint
	@$(MAKE) --no-print-directory static
	@$(MAKE) --no-print-directory usage
	@$(MAKE) --no-print-directory test-fast
	@echo "==> check-fast passed (the full gate is CI's: make check)"

# The step may run on the step host (project.yaml `steps.test-fast`, the image of `test`): the snapshot there carries the history
# and origin/master the selection reads. packages/testing/src/fast-tier.ts picks `none`, `changed <merge base>` or `full <reason>`
# and names the tests near the change: every mode runs first-steps, then the rest of its selection. The rest stops at the
# first failed file (TEST_BAIL=1): the likely failures are behind it, and a red run proves nothing.
test-fast:
	@$(call slot,test-fast) sh scripts/test-env.sh make --no-print-directory test-fast-steps TEST_WORKERS=$(TEST_WORKERS) HEAVY_WORKERS=$(HEAVY_WORKERS)

test-fast-steps:
	@out="$$(bun packages/testing/src/fast-tier.ts)" || exit 1; sel="$$(echo "$$out" | sed -n 1p)"; near="$$(echo "$$out" | sed -n 2p)"; echo "==> test-fast: $$sel"; \
		$(MAKE) --no-print-directory first-steps NEAR="$$near" TEST_BAIL=1 || exit $$?; \
		case "$$sel" in \
			none) ;; \
			full*) $(MAKE) --no-print-directory test-steps NEAR="$$near" AFTER_FIRST=1 TEST_BAIL=1 ;; \
			*) $(MAKE) --no-print-directory test-steps NEAR="$$near" AFTER_FIRST=1 TEST_BAIL=1 CHANGED="--changed=$$(echo "$$sel" | cut -d" " -f2)" ;; \
		esac

first-steps:
	@echo "==> test (first: the repo scans and the tests near the change)"
	@for f in $(SCAN_TESTS); do [ -f "$$f" ] || { echo "SCAN_TESTS names $$f, which is not a file"; exit 1; }; done
	@bun test --parallel=$(TEST_WORKERS) --bail=$(TEST_BAIL) $(BUN_TEST_BASE) $(call junit,scan) $(FIRST_TESTS)

# Home, and no slot: three light files on one worker (a slot would queue it behind a guessed 3.5 GiB first), and the drift check needs the usage-tracker checkout.
usage:
	@echo "==> usage (the suites that apply usage-tracker's migrations)"
	@USAGE_REQUIRED=1 sh scripts/test-env.sh bun test --parallel=1 $(BUN_TEST_BASE) $(USAGE_TESTS)

test-steps:
	@echo "==> test (bun test --parallel=$(TEST_WORKERS), slowest files first; then the files of .heavy-tests with --parallel=$(HEAVY_WORKERS))"
	@for f in $(HEAVY_TESTS); do [ -f "$$f" ] || { echo ".heavy-tests names $$f, which is not a file"; exit 1; }; done
	@bun packages/testing/src/sweep.ts && sh -c '$(TEST_CMD)'

# Re-record how long each test file takes (run on an idle machine, then commit the file; the step stays on the mini, as the file is written here): `bun test --parallel` reads it to
# start the slowest files first. A file with no entry counts as the median, so a stale record only costs speed.
test-timings:
	@FACTORY_SLOT_REMOTE=0 $(MAKE) --no-print-directory check BUN_TEST_BASE="$(BUN_TEST_BASE) --update-timings"

fmt:
	@bun fmt --no-script

# A release (~/.agent-workflows/releases/<sha>, live via `current`) is what runs, never this checkout; scripts/deploy.sh owns the steps.
deploy:
	@DRY_RUN="$(DRY_RUN)" /bin/zsh scripts/deploy.sh

verify:
	@/bin/zsh scripts/verify.sh

# The browser extension of the YouTube door (packages/youtube-extension/README.md). Mini only: the token and macbook-file.
youtube-extension:
	@DELIVER="$(DELIVER)" /bin/zsh scripts/youtube-extension.sh

# The deployed commit sha, one line, read-only: what `make deploy` last left live (the factory checks a shipped commit against it).
version:
	@tr -d '[:space:]' < "$${AGW_ROOT:-$$HOME/.agent-workflows}/data/deployed-sha"; echo

# The cases of the iris-triage and iris-gist suites, mined from the journal (packages/host/src/eval-mine-iris.ts). Private: written under
# $AGW_EVAL_DIR, not into the repo. Read-only on the journal.
eval-mine-iris:
	@secrets-run run --env-file=.env.journal.tpl -- sh -c 'AGW_PG_URL="postgres://agent_workflows:$$(bun -e "process.stdout.write(encodeURIComponent(process.env.AGW_PG_PASSWORD))")@127.0.0.1:5432/agent_workflows" exec bun packages/host/src/eval-mine-iris.ts'

# The HyperDX dashboard `agw` and its alerts, upserted by name from packages/hyperdx/definitions through the `agw hdx` door
# (the door holds the credentials). ARGS='--dry-run' validates and prints the plan; ARGS='--env local' targets the dev ClickStack.
hyperdx-apply:
	@bun packages/hyperdx/src/cli.ts apply $(ARGS)

# The inverse: write the live dashboard and its agw-tagged alerts back into packages/hyperdx/definitions (capture a UI edit).
hyperdx-export:
	@bun packages/hyperdx/src/cli.ts export $(ARGS)

# A live call per route through `agw smoke route`, each proved by its usage.records and agw.runs rows (scripts/live-routes.sh).
live-routes:
	@/bin/zsh scripts/live-routes.sh $(ROUTES)

# The OpenCode live suites (packages/opencode-host/README.md §Tests): the real binary, the gateway, cents. Each test waits up to
# 300 s for its model turn, so a red environment (a spent credit pool, a binary that does not start) used to cost a quarter of an
# hour a run: --bail=1 stops at the first failed test, and timeout caps the whole run. Mini only (secrets-run reads .env.tpl).
# The gateway door token is not in .env.tpl: scripts/with-door-token.sh reads it from the door-tokens file when unset.
LIVE_TIMEOUT ?= 600
live-opencode:
	@sh scripts/with-door-token.sh $(call slot,opencode live) env AGW_LIVE=1 secrets-run run --env-file=.env.tpl -- timeout $(LIVE_TIMEOUT) bun test --bail=1 packages/opencode-host/test/live

# The machine's one OpenCode build (packages/opencode-host/README.md §Pinned build). Run from
# the main checkout: ~/.local/bin/opencode and opencode-safe link to this checkout's scripts, so a linked worktree is
# refused (unless AGW_BIN_DIR redirects the links, a temp prefix for tests). Idempotent; never restarts the host, whose
# OpenCode server picks the new binary up on its next start. Order: the OpenCode build (fatal), then the links.
# AGW_OPENCODE_ROOT and AGW_BIN_DIR (absolute paths) redirect the install and the links; see scripts/pins.sh.
install-opencode:
	@if [ -z "$$AGW_BIN_DIR" ] && [ "$$(git -C "$(CURDIR)" rev-parse --absolute-git-dir)" != "$$(git -C "$(CURDIR)" rev-parse --path-format=absolute --git-common-dir)" ]; then \
		echo "install-opencode: run it from the main checkout, not a linked worktree (the machine-wide links point at this checkout)" >&2; exit 1; fi
	@scripts/pins.sh root bin >/dev/null
	@scripts/install-opencode-bin.sh
	@bin="$$(scripts/pins.sh root bin)"; mkdir -p "$$bin"; \
		ln -sfn "$(CURDIR)/scripts/opencode" "$$bin/opencode"; \
		ln -sfn "$(CURDIR)/scripts/opencode-safe" "$$bin/opencode-safe"; \
		echo "linked $$bin/opencode and $$bin/opencode-safe -> $(CURDIR)/scripts"

# The headed Chrome behind web.fetch's browser fallback (AGW_BROWSER_CDP_URL in .env.tpl). Not a release artifact: the
# profile and its cookies live in ~/.local/share/research-chrome, so it is installed once per machine. Idempotent; a
# Chrome already running on that profile keeps running: the agent is a supervisor loop that waits while 9222 answers and
# starts Chrome when it stops. An unchanged, loaded agent is left alone; a changed plist is the only reason to boot it
# out and in again.
research-chrome:
	@plist="$$HOME/Library/LaunchAgents/com.jkrumm.research-chrome.plist"; tmp="$$plist.tmp.$$$$"; target="gui/$$(id -u)/com.jkrumm.research-chrome"; \
		probe() { curl -fs -m 2 http://127.0.0.1:9222/json/version >/dev/null; }; \
		mkdir -p "$$HOME/Library/LaunchAgents" "$$HOME/.local/share/research-chrome"; \
		/usr/bin/sed -e "s|__HOME__|$$HOME|g" deploy/com.jkrumm.research-chrome.plist.template > "$$tmp" \
			&& plutil -lint "$$tmp" >/dev/null || { rm -f "$$tmp"; echo "research-chrome: rendering the plist failed" >&2; exit 1; }; \
		if launchctl print "$$target" >/dev/null 2>&1 && cmp -s "$$tmp" "$$plist"; then \
			rm -f "$$tmp"; probe || launchctl kickstart "$$target"; \
		else \
			mv -f "$$tmp" "$$plist"; launchctl bootout "$$target" 2>/dev/null; \
			for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print "$$target" >/dev/null 2>&1 || break; sleep 1; done; \
			launchctl bootstrap "gui/$$(id -u)" "$$plist" || exit 1; \
		fi; \
		for i in 1 2 3 4 5 6 7 8 9 10; do probe && { echo "research-chrome: DevTools answers on 127.0.0.1:9222"; exit 0; }; sleep 1; done; \
		echo "research-chrome: loaded, but DevTools does not answer on 127.0.0.1:9222" >&2; exit 1

# The price watch (docs/shop.md §Watch): `agw shop watch` every six hours under jobrun. Not a release artifact: it only asks
# the deployed host, so it is installed once per machine from this checkout's template. Idempotent. The first run happens
# here, where someone is present, so a missing or invalid ~/.agent-workflows/data/shop/watch.json fails now and not at 3 a.m.
SHOP_WATCH_LABEL := com.jkrumm.agent-workflows-shop-watch
shop-watch-setup:
	@plist="$$HOME/Library/LaunchAgents/$(SHOP_WATCH_LABEL).plist"; tmp="$$plist.tmp.$$$$"; target="gui/$$(id -u)/$(SHOP_WATCH_LABEL)"; \
		mkdir -p "$$HOME/Library/LaunchAgents" "$$HOME/Library/Logs"; \
		/usr/bin/sed -e "s|__HOME__|$$HOME|g" deploy/$(SHOP_WATCH_LABEL).plist.template > "$$tmp" \
			&& plutil -lint "$$tmp" >/dev/null || { rm -f "$$tmp"; echo "shop-watch: rendering the plist failed" >&2; exit 1; }; \
		if launchctl print "$$target" >/dev/null 2>&1 && cmp -s "$$tmp" "$$plist"; then rm -f "$$tmp"; \
		else \
			mv -f "$$tmp" "$$plist"; launchctl bootout "$$target" 2>/dev/null; \
			for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print "$$target" >/dev/null 2>&1 || break; sleep 1; done; \
			launchctl bootstrap "gui/$$(id -u)" "$$plist" || exit 1; \
		fi; \
		echo "shop-watch: loaded $(SHOP_WATCH_LABEL); first run:"; \
		AGW_CALLER=shop-watch "$$HOME/.local/bin/jobrun" $(SHOP_WATCH_LABEL) --owner agent-workflows --every 21600 --timeout 1800 -- "$$HOME/.local/bin/agw" shop watch --commit

shop-watch-teardown:
	@launchctl bootout "gui/$$(id -u)/$(SHOP_WATCH_LABEL)" 2>/dev/null; rm -f "$$HOME/Library/LaunchAgents/$(SHOP_WATCH_LABEL).plist" "$$HOME/.local/state/jobs/$(SHOP_WATCH_LABEL).json"; echo "shop-watch: removed $(SHOP_WATCH_LABEL)"

# The weekly vault steward (packages/host/src/workflows/vault-steward/README.md): `agw vault-steward --commit` on Sundays
# 05:00 under jobrun. Installed once per machine like shop-watch. Idempotent. The run made here is a dry run (no --commit):
# it prints each page's diff and writes nothing, where someone is present to read it.
VAULT_STEWARD_LABEL := com.jkrumm.agent-workflows-vault-steward
vault-steward-setup:
	@plist="$$HOME/Library/LaunchAgents/$(VAULT_STEWARD_LABEL).plist"; tmp="$$plist.tmp.$$$$"; target="gui/$$(id -u)/$(VAULT_STEWARD_LABEL)"; \
		mkdir -p "$$HOME/Library/LaunchAgents" "$$HOME/Library/Logs"; \
		/usr/bin/sed -e "s|__HOME__|$$HOME|g" deploy/$(VAULT_STEWARD_LABEL).plist.template > "$$tmp" \
			&& plutil -lint "$$tmp" >/dev/null || { rm -f "$$tmp"; echo "vault-steward: rendering the plist failed" >&2; exit 1; }; \
		if launchctl print "$$target" >/dev/null 2>&1 && cmp -s "$$tmp" "$$plist"; then rm -f "$$tmp"; \
		else \
			mv -f "$$tmp" "$$plist"; launchctl bootout "$$target" 2>/dev/null; \
			for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print "$$target" >/dev/null 2>&1 || break; sleep 1; done; \
			launchctl bootstrap "gui/$$(id -u)" "$$plist" || exit 1; \
		fi; \
		echo "vault-steward: loaded $(VAULT_STEWARD_LABEL); dry run:"; \
		AGW_CALLER=vault-steward "$$HOME/.local/bin/agw" vault-steward --wait 14400 --format plain

vault-steward-teardown:
	@launchctl bootout "gui/$$(id -u)/$(VAULT_STEWARD_LABEL)" 2>/dev/null; rm -f "$$HOME/Library/LaunchAgents/$(VAULT_STEWARD_LABEL).plist" "$$HOME/.local/state/jobs/$(VAULT_STEWARD_LABEL).json"; echo "vault-steward: removed $(VAULT_STEWARD_LABEL)"

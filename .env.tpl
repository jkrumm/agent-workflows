# The inference gateway (packages/gateway, its own LaunchAgent): every model call of the host, the audio process and the
# OpenCode server goes through it. Plain loopback value, not a secret; agw holds no provider key. The host and the audio
# process authenticate with AGW_API_SECRET, OpenCode's providers with the `agw-opencode` door token, which
# launch.sh reads from data/door-tokens into AGW_GATEWAY_TOOL_TOKEN for the host only.
AGW_GATEWAY_URL=http://127.0.0.1:7794
# web.* capabilities: Tavily search fallback and Extract, Context7 docs (both shared common items).
TAVILY_API_KEY=op://common/tavily/API_KEY
CONTEXT7_API_KEY=op://common/context7/API_KEY
# web.package's github-release lookups: a no-permission public-read PAT lifts GitHub's 60 requests per hour per IP to 5000
# (a missing one is a 403 for every job on the host). Same ref the research-gateway used; already in the mini's cache.
GITHUB_TOKEN=op://vps/research-gateway/GITHUB_TOKEN
# hdx.* capabilities (HyperDX/ClickStack HTTP API), prod: the agent access key and the domain the capability builds
# https://hyperdx.<domain> from. Local needs no ref: its key is read from ~/.config/hyperdx/local.env at call time.
HYPERDX_PROD_ACCESS_KEY=op://vps/clickstack/AGENT_ACCESS_KEY
HYPERDX_DOMAIN=op://vps/config/DOMAIN
# The factory (software-factory) is the one producer of agent state: `agw agents` reads `factory read overview` and
# `factory read sessions --live`, which need this token in their environment (exit 3 without it).
FACTORY_TOKEN=op://mini/software-factory/FACTORY_TOKEN
# The factory's read-only token: the OpenCode server passes it to its tool shells (packages/opencode-host serverEnv), so the
# stall steward (agents/factory-steward) runs `factory read chain`, `factory plan show` and `factory issue show`. Never the
# owner token above: a shell agent can run any command.
FACTORY_READ_TOKEN=op://mini/software-factory/FACTORY_READ_TOKEN
# Host (scripts/launch.sh). The API secret is also what `make deploy` writes into the CLI's env file.
AGW_API_SECRET=op://mini/agent-workflows/API_SECRET
# Span and log export: the host agent's loopback OTLP receiver (dotfiles docs/host-agent.md). It holds the ClickStack key,
# queues on disk and takes no key itself, so nothing here is secret. A restart of ClickStack costs the queue nothing.
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4417
# Journal database password; launch.sh builds AGW_PG_URL from it (percent-encoding it).
AGW_PG_PASSWORD=op://mini/vps-dev/AGENT_WORKFLOWS_DB_PASSWORD
# Usage database (schema `usage` in `shared`, role `usage`): the middleware outbox writes usage rows there. launch.sh builds
# USAGE_PG_URL from the password, the same way.
USAGE_PG_PASSWORD=op://mini/vps-dev/SHARED_USAGE_DB_PASSWORD
# web.fetch's browser fallback: the loopback DevTools endpoint of the headed research Chrome (`make research-chrome`). Plain
# value, not a secret. Unset, the fallback is off.
AGW_BROWSER_CDP_URL=http://127.0.0.1:9222
# Where the friction job files issues (plain value, not a secret: passes through secrets-run as is).
AGW_FRICTION_REPO=jkrumm/agent-workflows
# Audio process (packages/audio): the STT language steer the door's transcriptions send when a client sets none (plain
# value, as audio-gateway sets it). Its lanes derive the OpenAI, Gemini and Replicate bases from AGW_GATEWAY_URL.
STT_PROMPT=Die Aufnahme ist auf Deutsch oder Englisch.
# Product names the transcription model spells as written here (comma separated, one context_bias field each, Voxtral
# only); a client's own context_bias wins. No names of people: the repo is public.
STT_CONTEXT_BIAS=Herdr,Claude Code,Codex,Hermes,Iris,Basalt,RollHook,HyperDX,TickTick
# The podcast notice (ntfy, topic `updates`): the publish token, a required deploy secret like every ref here (unseeded:
# launch.sh refuses to start). The base URL (NTFY_URL) is deployment config that launch.sh reads from the ntfy server
# config when unset; only that one missing turns the notice off.
NTFY_TOKEN=op://common/ntfy/TOKEN
# Audiobookshelf, where the podcast's publish stage uploads an episode (audio process).
ABS_URL=op://vps/audiobookshelf/URL
ABS_API_KEY=op://vps/audiobookshelf/API_KEY

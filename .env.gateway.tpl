# The inference gateway (scripts/launch-gateway.sh, packages/gateway): only what it needs. Every ref is already in the
# mini's secrets cache: the IU pair (the only process that holds it since Wave 3) and refs .env.tpl holds too. A new ref
# must be seeded before the deploy that needs it (AGENTS.md, the secrets-cache gotcha).
# The personal IU key (IU_KEY_ID=personal is set by the launcher). The Athena team key never reaches this process.
IU_API_KEY=op://common/anthropic/API_KEY
IU_BASE_URL=op://common/anthropic/BASE_URL
# The door's API secret (callers present it as a bearer or x-api-key).
AGW_API_SECRET=op://mini/agent-workflows/API_SECRET
# Usage database (schema `usage`, role `usage`): launch-gateway.sh builds USAGE_PG_URL from the password.
USAGE_PG_PASSWORD=op://mini/vps-dev/SHARED_USAGE_DB_PASSWORD
# Span and log export: the host agent's loopback OTLP receiver (dotfiles docs/host-agent.md), no key: it holds the ClickStack key.
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4417

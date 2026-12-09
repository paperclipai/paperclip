#!/usr/bin/env bash
# Seeds a scratch instance with a small synthetic org for recording (no real data, no agent runs:
# agents use the `headless` adapter, which never launches an agent tool).
# Usage: seed.sh <base-url>   e.g. seed.sh http://127.0.0.1:3199
# Prints the created ids as JSON on stdout, for building --inputs.
set -euo pipefail
BASE="${1:?base url}"
post() { curl -sS -f -X POST "$BASE$1" -H 'content-type: application/json' -d "$2"; }
id() { jq -r '.id'; }

COMPANY=$(post /api/companies '{"name":"Acme Rockets","description":"Synthetic company for recording","budgetMonthlyCents":50000}' | id)
CEO=$(post "/api/companies/$COMPANY/agents" '{"name":"Ada","role":"ceo","adapterType":"headless","budgetMonthlyCents":10000}' | id)
ENG=$(post "/api/companies/$COMPANY/agents" "{\"name\":\"Grace\",\"role\":\"engineer\",\"adapterType\":\"headless\",\"reportsTo\":\"$CEO\"}" | id)
GOAL=$(post "/api/companies/$COMPANY/goals" "{\"title\":\"Reach orbit\",\"description\":\"Ship the first rocket\",\"ownerAgentId\":\"$CEO\"}" | id)
PROJECT=$(post "/api/companies/$COMPANY/projects" "{\"name\":\"Engine\",\"description\":\"Build the engine\",\"goalId\":\"$GOAL\",\"leadAgentId\":\"$ENG\"}" | id)
ISSUE=$(post "/api/companies/$COMPANY/issues" "{\"title\":\"Design the nozzle\",\"description\":\"Non-ASCII: café, 東京, emoji 🚀\",\"projectId\":\"$PROJECT\",\"assigneeAgentId\":\"$ENG\"}" | id)
ROUTINE=$(post "/api/companies/$COMPANY/routines" "{\"title\":\"Weekly status\",\"description\":\"Summarise progress\",\"assigneeAgentId\":\"$CEO\",\"status\":\"paused\"}" | id)

jq -n --arg companyId "$COMPANY" --arg ceoId "$CEO" --arg agentId "$ENG" --arg goalId "$GOAL" \
  --arg projectId "$PROJECT" --arg issueId "$ISSUE" --arg routineId "$ROUTINE" \
  '{companyId:$companyId, ceoId:$ceoId, agentId:$agentId, goalId:$goalId, projectId:$projectId, issueId:$issueId, routineId:$routineId}'

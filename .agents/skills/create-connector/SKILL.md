---
name: create-connector
description: >-
  Create a Paperclip app connector end-to-end: research official docs, run a
  product alignment interview to pick the right track (MCP, REST adapter,
  managed OAuth, skills, chat, or aggregator), implement, and prove live.
---

# Create a Paperclip Connector

For an existing personal agent joining the company as a named participant,
use [create-external-bot-integration](../create-external-bot-integration/SKILL.md).
This workflow applies to an app supplying tools or channels to agents.

Build a Paperclip connector so it works the way a user expects — not just by wrapping the first MCP URL you find.

This skill is a thin dispatcher over the canonical contract in [CONNECTOR-PLAYBOOK.md](../../../doc/connections/CONNECTOR-PLAYBOOK.md). Read the playbook first; do not duplicate or bypass its rules.

## Workflow Checklist

```text
- [ ] Phase 0.1: Primary-source research & feasibility audit (per CONNECTOR-PLAYBOOK.md §Phase 0.1)
- [ ] Phase 0.2: Present brief-template.md & run alignment interview (STOP GATE 1)
- [ ] Implement: Load only the approved track guide(s) and build end-to-end (STOP GATE 2 if vendor app registration is needed)
- [ ] Verify: Run brand checks, token gates, focused Vitest, and pnpm verify
- [ ] Live proof: Run isolated dev-box UI walk & Production Validation lifecycle (STOP GATE 3)
- [ ] PR handoff: Prepare and submit PR via prepare-paperclip-pr
```

## Mandatory Stop Gates

1. **STOP GATE 1 (Before coding):** Follow [Phase 0 in CONNECTOR-PLAYBOOK.md](../../../doc/connections/CONNECTOR-PLAYBOOK.md#phase-0-research-first-then-interview). Fill out [brief-template.md](brief-template.md) with cited official docs, lead with a single recommended track, and wait for the requester to confirm the brief before editing any file.
2. **STOP GATE 2 (Vendor app registration / Track C):** If the provider requires a Paperclip-owned OAuth app or vendor verification, pause and give the user the exact callback URI (`https://my.paperclip.app/v1/connector/oauth/<provider>/callback`), required scopes, and AWS Secrets Manager target. Never fabricate or commit credentials.
3. **STOP GATE 3 (Interactive OAuth / live proof):** When real browser sign-in or a scoped test credential is needed for the [Production Validation](../../../doc/connections/CONNECTOR-PLAYBOOK.md#step-9-align-with-production-validation) walk in an isolated instance (`paperclipai worktree init && pnpm dev`), ask the user to complete sign-in rather than guessing or skipping live proof.

## Track Guides (Load Only What Applies)

After STOP GATE 1 is approved, read **only** the matching track guide(s) alongside [CONNECTOR-PLAYBOOK.md](../../../doc/connections/CONNECTOR-PLAYBOOK.md):

| Track | When selected | Guide |
| --- | --- | --- |
| **A — Curated Remote MCP** | Official Cloud-reachable HTTP MCP server fits `AppDefinition` | [tracks/remote-mcp.md](../../../doc/connections/tracks/remote-mcp.md) |
| **B — Reviewed Native REST Adapter** | No hosted MCP, or official MCP misses core user jobs | [tracks/rest-adapter.md](../../../doc/connections/tracks/rest-adapter.md) |
| **C — Managed OAuth & Multi-Service Suites** | Needs Paperclip Cloud broker or combined multi-service consent | [tracks/managed-oauth-suite.md](../../../doc/connections/tracks/managed-oauth-suite.md) |
| **D — Connector Skills & Agent Instructions** | Agents need standing guidance or bundled skill + resource assignment | [tracks/connector-skills.md](../../../doc/connections/tracks/connector-skills.md) |
| **E — Chat & Conversation Channels** | Two-way messaging surface with Q01–Q11 coverage | [tracks/chat-channel.md](../../../doc/connections/tracks/chat-channel.md) |
| **F — Local-Only / Aggregators** | Desktop-only MCP, closed partner gate, or Composio/Arcade routing | [tracks/local-and-aggregators.md](../../../doc/connections/tracks/local-and-aggregators.md) |
| **Deep Reference** | Full `AppDefinition` field tables, troubleshooting, proposal template | [tracks/app-definition-reference.md](../../../doc/connections/tracks/app-definition-reference.md) |

> **Catalog regeneration note (Track A):** `pnpm connections:ingest-app-definitions` requires a local `paperclip-content` research checkout (or `PAPERCLIP_CONTENT_TEMPLATES`). Without the external research corpus, run `pnpm connections:ingest-app-definitions --definitions-only` to regenerate definitions while preserving the checked-in ingestion report.

## Verification & PR Handoff

1. Run the verification ladder from [CONNECTOR-PLAYBOOK.md §Definition of Done](../../../doc/connections/CONNECTOR-PLAYBOOK.md#definition-of-done):
   - `node scripts/check-app-brand-assets.mjs`
   - `pnpm check:token-gates`
   - Focused Vitest suites for manifest, server/gateway/auth/SSRF/company-isolation, UI (`AppsConnect.test.tsx`, `Browse.test.tsx`), and your new connector tests
   - `pnpm verify` (and `pnpm test:e2e` if routing, setup, or OAuth UI changed)
2. Complete the [Production Validation](../../../doc/connections/CONNECTOR-PLAYBOOK.md#step-9-align-with-production-validation) walk and record the evidence matrix.
3. Hand off commit, checks, and PR creation to [prepare-paperclip-pr](../prepare-paperclip-pr/SKILL.md), including the Production Validation matrix and any `paperclip-cloud` broker deployment order notes in the PR body.

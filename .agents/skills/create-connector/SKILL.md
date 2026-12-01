---
name: create-connector
description: >-
  Create a new Paperclip app connector end-to-end, starting with primary-source
  research and a product alignment interview to choose the right architecture
  (remote MCP, native REST adapter, managed OAuth suite, bundled skill/instructions,
  chat channel, or aggregator fallback). Use when asked to add, build, design,
  or scaffold a new Paperclip connector or integration.
---

# Create a Paperclip Connector

Build a new Paperclip connector end-to-end so it works the way a user expects — not just by wrapping the first MCP URL you find.

The canonical contract is [CONNECTOR-PLAYBOOK.md](../../../doc/connections/CONNECTOR-PLAYBOOK.md). Follow this workflow in order and **never skip the Phase 1–2 alignment gate**.

## Workflow Progress

Track these phases explicitly:

```text
- [ ] Phase 1: Rapid primary-source research (repo + vendor docs + live metadata)
- [ ] Phase 2: Present Connector Brief & run product alignment interview (GATE)
- [ ] Phase 3: Load matching track guide(s) and implement end-to-end
- [ ] Phase 4: Run deterministic tests, brand checks, and token gates
- [ ] Phase 5: Isolated dev-box UI walk & live-provider proof
- [ ] Phase 6: Prepare PR with validation evidence
```

---

## Phase 1: Deep Primary-Source Research & Feasibility Audit (Before Asking the User)

Never guess from memory or rely on search snippets alone. Actively read the vendor's **current official developer documentation** (MCP docs, REST/Graph API docs, OAuth/auth docs, app-review/allowlist policies, and pricing/plan pages) so you know what is actually feasible before talking to the user.

1. **Check the repo for existing coverage or collisions:**
   - `packages/shared/src/app-definitions/` (existing native app or standalone sub-app like `microsoft-teams.json`)
   - `packages/shared/src/self-serve-mcp-research.json` and `packages/shared/src/aggregator-app-catalog.ts`
   - `server/src/services/connectors/` (existing REST adapters or `connector-runtime.ts` contributions)
2. **Audit official vendor documentation & live metadata for feasibility:**
   - **Exact product & surfaces:** Disambiguate overloaded names (e.g., Paper.design vs. Dropbox Paper) and identify single app vs. multi-product suite (e.g., Microsoft 365).
   - **Allowlisting, app review & partner gates:** Does connecting require vendor allowlisting, closed partner approval, OAuth app verification (e.g., restricted scopes, Publisher Verification), or tenant-admin consent before ordinary users can sign in?
   - **MCP vs. REST capability parity:** If an official MCP exists, is it Cloud-reachable Streamable HTTP or desktop/local-only? Compare its actual tool list against the official REST API — flag if MCP is read-only, preview-gated, or missing core actions users expect.
   - **Auth, registration & redirect rules (non-registering):** Probe RFC 9728 / RFC 8414 metadata if remote MCP exists, check CIMD/DCR vs. fixed-callback requirements, documented minimum scopes, redirect-URI constraints, API-key/PAT availability, and token refresh/expiry rules. Never execute DCR during research.
   - **Plan, seat & quota walls:** Check whether MCP or API access requires a paid/Enterprise tier, beta enrollment, or strict rate limits.
   - **Privacy & content risks:** Check whether the connector touches private personal data (`grantKinds: ["user"]`) or untrusted external content needing prompt-injection screening.

---

## Phase 2: Proactive Recommendation & Product Alignment Interview (Mandatory Gate)

Before editing any file, fill out [brief-template.md](brief-template.md) with your Phase 1 findings (citing the exact official doc URLs you read) and present it to the user.

**Lead with a concrete recommendation — do not dump raw options and ask the user to architect it.** Given Paperclip's known tracks (A–F), proactively recommend the single best path for v1, explain *why* it beats the alternatives given the vendor's real constraints (e.g., allowlisting lead time, missing MCP writes, desktop-only MCP, or aggregator fallback), and propose staged sequencing if needed (e.g., *"Start with customer-owned OAuth or an experimental gate while vendor app verification runs"*).

Then ask **only the high-leverage product questions** that require human judgment (use the host's multiple-choice question tool when available, or concise numbered questions):
1. **Product & v1 scope:** Confirm the exact product and (for suites) which sub-services are in v1 vs. deferred.
2. **Top 3–5 user jobs:** Confirm what a user should be able to ask an agent to do on day one (reads, writes, proactive recall, rich cards, inbound messages).
3. **Approve or adjust the recommended path:** Confirm your recommended Track(s) and any trade-off (e.g., native REST adapter vs. read-only MCP, staged rollout around vendor app review, or deferring to an aggregator).
4. **Defaults:** Confirm personal (`user`) vs. shared (`organization`) grant default, whether `agentInstructions` / a bundled skill should be enabled by default, and whether an `experimentalFeatureKey` gate is needed.
5. **Human-gated prerequisites:** Confirm ownership for any vendor allowlist/app-review submission, `paperclip-cloud` broker credentials, or real test account for live proof.

**STOP GATE 1:** Wait for the user to confirm the Connector Brief before writing code.

---

## Phase 3: Load Only the Matching Track Guide(s) & Implement

Read [CONNECTOR-PLAYBOOK.md](../../../doc/connections/CONNECTOR-PLAYBOOK.md) (universal invariants & UX contract) plus **only** the track guide(s) selected in the approved Brief:

- **Track A — Curated Remote MCP:** [tracks/remote-mcp.md](../../../doc/connections/tracks/remote-mcp.md)
- **Track B — Reviewed Native REST Adapter:** [tracks/rest-adapter.md](../../../doc/connections/tracks/rest-adapter.md)
- **Track C — Managed OAuth & Multi-Service Suites:** [tracks/managed-oauth-suite.md](../../../doc/connections/tracks/managed-oauth-suite.md)
- **Track D — Connector Skills & Agent Instructions:** [tracks/connector-skills.md](../../../doc/connections/tracks/connector-skills.md)
- **Track E — Chat & Conversation Channels:** [tracks/chat-channel.md](../../../doc/connections/tracks/chat-channel.md)
- **Track F — Local-Only / Unreachable / Aggregator:** [tracks/local-and-aggregators.md](../../../doc/connections/tracks/local-and-aggregators.md)
- **Deep Reference (fields, troubleshooting, proposal template):** [tracks/app-definition-reference.md](../../../doc/connections/tracks/app-definition-reference.md)

Execute in this order:
1. **Official branding first** ([CONNECTOR-ICONS.md](../../../doc/connections/CONNECTOR-ICONS.md)): add sanitized official SVG (or ≥128×128 PNG) to `ui/public/brands/apps/` and register in `ui/public/brands/apps/manifest.json`.
2. **Permission review:** add reviewed scopes, actions, and official docs URL to `doc/connections/tool-method-permission-reviews.json`.
3. **Catalog & runtime implementation:**
   - Track A: update `scripts/ingest-app-definitions.mjs` or `scripts/app-definition-overrides/<slug>.json`, then run `pnpm connections:ingest-app-definitions` and inspect the diff for unrelated churn.
   - Track B: implement `server/src/services/connectors/<provider>/` and register in `server/src/services/connectors/rest-registry.ts`.
   - Track C: implement `paperclip-cloud` broker profile + `paperclip` service-consent picker / draft intent / scope capping / experimental gate.
   - Track D: author `agentInstructions` in `packages/shared/src/app-definitions/<slug>.json` or register a `ConnectorDefinition` in `server/src/services/connector-runtime.ts`.
   - Track E: implement channel module + `CHAT-CONNECTOR-UX.md` + `CHAT-QUESTION-COVERAGE.md`.
4. **Provider doc:** add `doc/connections/<PROVIDER>.md` with service involvement statement, Mermaid sequence diagram + exact endpoints, admin setup, and consent-delay notes.

**STOP GATE 2 (Track C / Vendor App Registration):** If the vendor requires a Paperclip-owned OAuth client ID/secret or app verification, pause and give the user the exact callback URI (`https://my.paperclip.app/v1/connector/oauth/<provider>/callback`), required scopes, and AWS Secrets Manager target. Never fabricate or commit credentials.

---

## Phase 4: Deterministic Tests, Brand Checks & Token Gates

Write tests covering manifest invariants, auth/OAuth/SSRF/company-isolation/secret-redaction, track-specific adapter/skill/channel behavior, and UI setup + Storybooks. Run:

```sh
node scripts/check-app-brand-assets.mjs
pnpm check:token-gates
pnpm exec vitest run \
  packages/shared/src/app-definitions.test.ts \
  server/src/__tests__/tool-access-service.test.ts \
  server/src/__tests__/generic-mcp-connection.test.ts \
  ui/src/pages/apps/AppsConnect.test.tsx \
  ui/src/pages/apps/Browse.test.tsx
```

Add your new connector's unit/integration test files to the command, then run `pnpm verify` (and `pnpm test:e2e` if routing, setup, or OAuth UI changed).

---

## Phase 5: Isolated UI Walk & Live-Provider Proof

1. Start an isolated instance (`paperclipai worktree init && pnpm dev`, check port with `pnpm dev:list`).
2. Verify `/<company-prefix>/apps`, `/<company-prefix>/apps/connect?source=<slug>`, cancel → **Finish setup** resume, and Permissions → **Test**.
3. **STOP GATE 3 (Interactive OAuth / Real Account):** When real browser sign-in or a test credential is needed for live proof, ask the user to complete sign-in (or supply a scoped test key in the isolated instance) rather than guessing or skipping live proof.
4. Complete the [Production Validation](../../../doc/connections/CONNECTOR-PLAYBOOK.md#step-9-align-with-production-validation) lifecycle (preflight → connect → catalog → safe read → write governance → refresh/reconnect → revoke → canary secret scan).

---

## Phase 6: PR Handoff

1. Check `git status --short` and `git diff --stat` — never commit unrelated worktree changes, scratch artifacts, or credentials.
2. Fill out every section of `.github/PULL_REQUEST_TEMPLATE.md` (including Model Used), the Production Validation evidence matrix, and any `paperclip-cloud` broker deployment order notes.

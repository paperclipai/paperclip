# Track B: Reviewed Native REST Adapter

Use this track when an official remote HTTP MCP server **does not exist**, is **desktop/local-only**, is **preview/unreliable**, or **fails to cover the core read/write jobs users expect** — while the provider offers a well-documented HTTPS REST API.

> **Hard rule:** Setting `transport: "rest_api"` in an `AppDefinition` never enables arbitrary HTTP execution. Only reviewed adapters registered in `server/src/services/connectors/rest-registry.ts` (or a dedicated reviewed adapter such as `browser-use-cloud` or `google-workspace-rest-tools`) execute through the connection gateway.

## Existing Reference Implementations

- **Standard REST registry adapters:** `server/src/services/connectors/supabase/` and `server/src/services/connectors/vercel/`, registered in `server/src/services/connectors/rest-registry.ts`.
- **Dual-transport (MCP + REST fallback/migration):** `server/src/google-workspace-rest-tools/` (`GOOGLE_WORKSPACE_TOOL_TRANSPORT`).
- **Stateful REST adapter + live UI pane + bundled skill:** `server/src/services/connectors/browser-use-cloud/` (see [BROWSER-USE.md](../BROWSER-USE.md)).

## When to Choose Track B Over Track A

Choose Track B during the upfront Connector Brief when:
1. The vendor has a stable REST API (e.g., Microsoft Graph, Figma REST, Supabase Management API, Vercel REST) and either **no hosted MCP** or a hosted MCP that is read-only / severely incomplete for the agreed top 3–5 user jobs.
2. Users need deterministic, strict-schema actions with clear risk classification (`read` vs `write` vs `destructive`), byte limits, and redaction guarantees that an upstream MCP does not provide.
3. The connection needs custom probe/health checks that do not trigger paid work or side effects.
4. **Dual-transport pairing (Track A + Track B):** When an official hosted MCP exists but lacks partner-critical writes or API-key authentication (e.g., `monday.com`), add a Track B `rest_api` method alongside the Track A `mcp_remote` method on the same `AppDefinition` rather than replacing it.

Keep the initial toolset **tight and job-focused** (typically 5–15 high-value tools covering the agreed user jobs) rather than wrapping 200 raw API endpoints. Add **zero new runtime npm dependencies** — use built-in `fetch`, `crypto`, `zod`, and `rest-transport.ts`.

## Module & Registry Contract

Keep all provider-specific endpoints, schemas, payload shaping, and error translation inside `server/src/services/connectors/<provider>/` (per `rules/module-boundaries.mdc`). Shared gateway code stays provider-agnostic and owns grants, policy, approvals, rate limits, and audit.

> **Registry scaling:** Do not grow `server/src/services/connectors/rest-registry.ts` past 1,000 lines (`rules/pull-request-review.mdc`). Register new adapters in a cohesive sub-registry file (such as `rest-registry-partner.ts` or a domain sub-registry) and spread it into `REST_CONNECTORS`. Every registered adapter is automatically checked by `server/src/services/connectors/rest-registry.contract.test.ts`.

Every standard REST adapter implements `RestConnector` in `server/src/services/connectors/rest-registry.ts`:

```ts
interface RestConnector {
  sourceTemplateKey: string;
  name: string;
  matches(connection: Connection): boolean;
  tools: Array<{
    name: string;
    title?: string | null;
    description?: string | null;
    inputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  }>;
  risk(name: string): ToolRiskLevel;
  isCurrent(entry: CatalogEntry): boolean;
  client(
    connection: Connection,
    headers: Record<string, string>,
    request: Request,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): {
    probe(): Promise<unknown>;
    invoke(name: string, parameters: unknown): Promise<unknown>;
  };
}
```

### Mandatory Adapter Invariants

1. **Pinned base URLs & strict path validation:** Never let agent arguments supply arbitrary URLs, hostnames, or path traversals (`..`). Strip trailing dots on validated hostnames, validate every ID/slug/ref with strict Zod regexes and `.strict()` schemas (using `oneOf` for mutually exclusive inputs) before constructing URLs, and reject malformed upstream container shapes (such as `{}` or `[{}]`).
2. **Safe, cheap `probe()`:** Health checks and setup verification must execute one narrow, read-only, zero-cost API call (e.g., current user/profile, project metadata, or workspace list) using the resolved credential headers. Never trigger paid work or writes during `probe()`.
3. **Explicit risk classification & schema hashing:**
   - Classify every tool explicitly in `risk(name)` (`read`, `write`, `destructive`) and mirror it in `annotations` (`readOnlyHint`, `destructiveHint`). Classify delete/remove/destroy/drop/purge/mutate operations as `destructive` unless explicitly allowlisted as reversible in `rest-registry.contract.test.ts`.
   - Compute deterministic `descriptorHash` / `stableHash` (`server/src/services/tool-catalog-hash.ts`) so `isCurrent(entry)` detects tool-schema changes cleanly for quarantine/review.
4. **Bounded responses, rate limits & redaction:**
   - Enforce a hard response byte ceiling (e.g., `2 MiB`), respect `signal` / `deadlineAt` timeouts, and preserve `Retry-After` on `429` responses.
   - Pass **both** success responses and error messages through `transport.sanitize` / `redactSensitiveText` (`server/src/redaction.ts`); never echo raw credentials or untrusted provider error bodies containing tokens.
   - Mark secret-bearing input fields in schemas so gateway argument summaries redact them and never return them.
5. **Untrusted content / prompt-injection screening:** When tools return external user-authored content (emails, comments, docs, tickets, meeting notes), route results through Paperclip's prompt-injection guard where applicable (see [GOOGLE-WORKSPACE.md](../GOOGLE-WORKSPACE.md) and `doc/prompt-injection-prevention.md`).
6. **Resource boundary enforcement:** If the `AppDefinition` declares `tenantFields` (e.g., `projectRef`, `teamId`, `siteId`), read them from `connection.config.methodConfig` in the adapter and enforce them on every API call so an agent cannot pivot to another project/team.

## Catalog, Auth, and UX Pairing

A Track B adapter still ships through the standard catalog pipeline:
- Official branding in `ui/public/brands/apps/` + `manifest.json` ([CONNECTOR-ICONS.md](../CONNECTOR-ICONS.md)).
- Reviewed `AppDefinition` with `transport: "rest_api"`, auth mode (`oauth` or `api_key`), `tenantFields` / `credentialFields`, and entry in `doc/connections/tool-method-permission-reviews.json`.
- If OAuth requires a Paperclip-owned fixed-callback app, pair this track with [Track C: Managed OAuth & Multi-Service Suites](./managed-oauth-suite.md).
- If agents need standing workflow guidance to chain the REST tools effectively, pair with [Track D: Connector-Provided Skills & Agent Instructions](./connector-skills.md).

## Verification Checklist (Track B Specific)

In addition to the universal verification ladder in [CONNECTOR-PLAYBOOK.md](../CONNECTOR-PLAYBOOK.md):
- **Unit tests (`server/src/services/connectors/<provider>/`):**
  - Every tool's valid input, invalid/traversal input rejection, and `.strict()` unknown-key rejection.
  - Exact outbound URL, HTTP method, headers, and timeout/abort handling using mocked `request`.
  - Oversized response truncation/rejection and credential redaction on 4xx/5xx provider errors.
  - Resource boundary enforcement (configured `projectRef`/`teamId` cannot be overridden by caller args).
  - `risk(name)` and `isCurrent(entry)` parity for every exported tool.
- **Gateway & policy tests:** Confirm `restConnectorFor(connection)` resolves the adapter, catalog refresh populates all tools with expected risk levels, writes respect Ask-first/Off policy, and company B cannot invoke company A's connection.
- **Live proof:** Run `probe()`, one safe read tool, and (on a disposable resource) one write tool through a real run-scoped gateway, then revoke and verify immediate fail-closed behavior.

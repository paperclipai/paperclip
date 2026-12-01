# AppDefinition Reference, Troubleshooting & Appendices

Deep reference extracted from [CONNECTOR-PLAYBOOK.md](../CONNECTOR-PLAYBOOK.md). Load this only when authoring or debugging `AppDefinition` fields, troubleshooting connector failures, writing a standalone connector proposal, or configuring provider app attribution.

## AppDefinition Field Reference

### App-level fields

| Field | Meaning and rule |
| --- | --- |
| `schemaVersion` | Must be `1`. Change only with a versioned migration plan. |
| `slug` | Stable lowercase kebab-case identity. Never rename after connections exist without a migration. |
| `name` | Provider/product name shown to users. |
| `description` | Plain-language outcome, not protocol marketing. |
| `categories` | One or more supported catalog categories. |
| `featured` | Optional merchandising signal, not availability. |
| `branding` | Local official `logoUrl`, optional `darkLogoUrl`; ingestion derives this from provenance. |
| `urlPatterns` | HTTPS patterns used to recognize pasted/generated provider URLs. Keep narrow enough to reject lookalikes. |
| `docsUrl` | Current official setup/protocol docs. |
| `setupPrerequisite` | Prerequisite users must understand or complete before credentials/consent. Includes CTA and optional ordered steps. |
| `redirectConstraints` | Currently `https-or-loopback-http`; fail before provider navigation when violated. |
| `methods` | Every genuinely supported connection method. At least one. |
| `availability` | Instance/provider availability and user-facing reason. Unavailable entries must not expose a dead action. |
| `ownershipAvailability` | Deployment override for ownership modes. Defaults currently enable `customer` and `dcr`, disable platform modes. |
| `experimentalFeatureKey` | Optional experimental flag key; shared availability checks enforce it before setup, discovery, and execution. |
| `agentInstructions` | Optional `{ id, version, text }` standing guidance template authored in `packages/shared/src/app-definitions/<slug>.json`. |

### Method fields

| Field | Meaning and rule |
| --- | --- |
| `key` | Stable method key stored on the connection as `connectionMethodKey`. |
| `label` | User-facing method label. Required in practice when multiple methods exist. |
| `transport` | `mcp_remote`, `local_stdio` (approved templates only), or `rest_api` (reviewed adapters only). |
| `auth` | `oauth`, `api_key`, or `none`. (Model bot/installation tokens via secret/grant architecture; do not invent a 4th auth enum.) |
| `ownershipModes` | Allowed OAuth client ownership modes (`dcr`, `customer`, `platform_shared`, `platform_provisioned`); also present for non-OAuth customer config. |
| `oauthStrategy` | Managed broker strategy. New definitions use `paperclip_cloud_connector`; `paperclip_id_connector` is legacy-migration-only. OAuth only. |
| `connectorProfile` | Managed connector capability/scope profile; required with `oauthStrategy`. |
| `oauthClientRegistration` | Optional `"dcr"` compatibility override when live evidence proves CIMD fails while DCR succeeds (requires `dcr` in `ownershipModes`). |
| `capabilityProfile` | User-facing read/write/mode grouping used for method selection. |
| `grantKinds` | Restricts identity to `organization`, `user`, and/or `agent`; omit for flexible methods. An `agent` method connects for exactly one chosen agent. |
| `whenToUse` | One sentence distinguishing this method from alternatives. |
| `defaults.serverUrl` | Exact fixed endpoint. For discovery-capable OAuth, omit fixed auth endpoints. |
| `defaults.serverUrlTemplate` | HTTPS endpoint with placeholders supplied by declared tenant/extension fields. Mutually exclusive with `serverUrl`. |
| `defaults.discoveryUrl` | Provider-specific discovery override only when reviewed metadata requires it. |
| `defaults.authorizationEndpoint` / `tokenEndpoint` | Authoritative fixed endpoints; ship only when provider lacks trustworthy discovery. |
| `defaults.metadataUrl` | Authorization metadata hint. |
| `defaults.scopesHint` | Explicit reviewed allowlist. Omit when docs do not require one; never copy every discovered scope. |
| `defaults.oauthAuthorizationParams` | Reviewed `access_type=offline` and/or `prompt=consent` behavior. |
| `defaults.toolArgumentDefaults` | Server-owned provider protocol arguments, hidden from caller schemas and authoritative on collision. |
| `tenantFields` / `extensionFields` | Account/project/region/resource and method-specific config fields. Mark optional narrowing `advanced: true`. |
| `configRequirements.atLeastOneOf` | Requires one of named tenant/extension fields. |
| `credentialFields` | Write-only secret/non-secret credential inputs (`secret: true` for write-only secrets). |
| `keyPlacement` | Provider request placement (use proven header path on `mcp_remote`). |
| `guidanceMd` | Setup and scoping guidance. No secrets or internal env-var names. |
| `consoleLinks` | Official registration, key, settings, and docs URLs. |
| `warnings` | Plan, preview, admin, financial, production-data, or destructive-action caveats. |
| `riskTier` | `S1` (low-risk reads), `S2` (business data/narrow writes), `S3` (broad content/ops), `S4` (payments, external sends, prod changes, deletion, tenant admin). |
| `requiredResourceFilters` | Reviewed resource boundaries — must be backed by server/wrapper enforcement, not only copy. |
| `credentialSources.vercelConnect` | Reviewed services, principal modes (`app`/`user`), scopes, and header placement for the Vercel Connect exception (authenticated `mcp_remote` only). |

### `FieldDef` Rules

Supports `text`, `password`, `textarea`, `datetime`, `select`, `checkbox`:
- Required non-checkbox fields need a `placeholder`.
- `select` needs at least one option; hidden fields need a `defaultValue`.
- `secret: true` only for write-only credential inputs; never smuggle secrets into tenant/extension config.
- `validation.pattern` is a JS regex string; always pair with a practical `maxLength`.
- `transport.location: "query"` modifies the normalized server URL; `"header"` creates a managed non-secret config header (distinct from `keyPlacement`).
- CSV fields deduplicate comma/newline-separated values; `omitFalse` prevents a false checkbox from projecting a query/header value.

---

## Troubleshooting & Failure Classification

| Symptom | Likely layer | What to inspect |
| --- | --- | --- |
| Store says Coming soon or Connect route is dead | Definition / availability / routing | `CONNECTABLE_APP_SLUGS`, store hidden set, method capability checks, `Browse.test.tsx`. |
| Direct `?source=<slug>` shows generic chooser | UI route state | `AppsConnect`, source slug lookup, availability. |
| Finish setup opens Edit config instead of resuming | Draft identity / resume | `resumeConnectionId`, stored `sourceTemplateKey`, `connectionMethodKey`, draft status. |
| OAuth never redirects | Method capability / client resolution | `ownershipModes`, metadata discovery, callback origin, manual-client requirement. |
| Provider rejects redirect URI | Deployment / provider rule | Actual browser origin, `PAPERCLIP_PUBLIC_URL`, `redirectConstraints`, provider app registration. |
| OAuth succeeds then immediately needs reconnect | Grant / secret sync or refresh | Org vs. user grant, token refs, default grant sync, expiry/refresh lease, `invalid_grant`. |
| Tools list but calls return 401 | Token audience / scope / placement | RFC 8707 `resource`, `scopesHint`, header prefix/name, endpoint path. |
| Health works but Test call fails | Gateway projection / policy | Selected grant, managed headers/args, effective profile/policy, catalog entry risk/status. |
| Required provider boilerplate appears in Test | Managed schema projection | `toolArgumentDefaults` and `projectedConnectionToolInputSchema`. |
| API key saves but is not sent | Placement or missing ref | `credentialFieldsFor`, `keyPlacement`, connection/grant refs, gateway header resolution. |
| New tool is classified `read` unexpectedly | Risk inference | Annotations, verb normalization, provider exception set, fixture. |
| Connection from another company is visible | Authorization bug | **Stop immediately**; add company-scope negative tests before any further testing. |
| Raw credential appears anywhere | Security incident | **Stop, revoke/rotate credential**, remove evidence, trace response/log/audit paths, add canary regression test. |

When a bug appears on one provider, reproduce it with a fixture or a second provider of the same auth/transport type. Fix the shared path when generic; keep provider workarounds narrow and documented.

---

## Provider App Attribution (AI / Router Providers)

When a provider supports application attribution (e.g., OpenRouter), credit Paperclip for managed requests using public product identity only — never company name, user ID, task, credential, or instance URL.

- OpenRouter policy lives in `packages/shared/src/openrouter-attribution.ts` (`HTTP-Referer: https://paperclip.ing`, `X-OpenRouter-Title: Paperclip`, `X-Title: Paperclip`, `X-OpenRouter-Categories: cloud-agent,programming-app`), applied only to actual OpenRouter endpoints (`openrouter.ai`, `eu.openrouter.ai`, `us.openrouter.ai`), never inferred from model names or repointed aliases.
- Verify outgoing headers from each pinned harness/SDK (Codex, Claude, OpenCode, Hermes, Pi), custom aliases, mixed-case conflicts, unrelated providers, secret safety, and a small live request. Record coverage limits explicitly.

---

## Documentation Standards for Per-Provider Connection Docs

Every provider doc under `doc/connections/<PROVIDER>.md` must include:
1. **Service involvement statement:** Explicitly state whether Paperclip ID or Paperclip Cloud broker participates (for RFC 7591 DCR, always "neither — DCR is instance-local").
2. **Sequence diagram + exact endpoints:** Mermaid diagram (no semicolons inside message text) plus exact authorize, token, registration, discovery, and callback paths.
3. **Administrator setup instructions:** What an admin must register (if anything), where, instance prerequisites, and end-to-end verification steps.
4. **Provider consent interaction guards:** Note any intentional provider UI delays (e.g., Sentry's 1-second Approve delay after pointer/keyboard interaction) so smoke tests do not misclassify them.

---

## Standalone Connector Proposal Template

```md
## Vendor
- App key / name / owner:
- Track: A (Remote MCP) / B (REST Adapter) / C (Managed OAuth Suite) / D (Skill/Instructions) / E (Chat Channel) / F (Deferred/Aggregator)
- Reason for track choice (and why a lighter path is or isn't enough):
- Security tier: S1 / S2 / S3 / S4

## User Jobs (Top 3–5)
1. ...

## Transport & Auth
- Transport & endpoint(s):
- Auth mode & OAuth client ownership:
- Scopes (exact reviewed allowlist):
- Grant identity (`user` / `organization` / `agent`):
- Secret storage (`paperclip_vault` / `vercel_connect`):
- Revocation behavior:

## Connection Flow (mandatory)
- Sequence diagram (Mermaid):
- Auth endpoints (authorize / token / registration / discovery / callback):
- Redirect constraints (probed):
- Paperclip ID / Paperclip Cloud broker involvement:

## Administrator Setup (mandatory)
- What the admin must register & where:
- Instance prerequisites (TLS, base URL, experimental flag, Cloud broker profile):
- How to verify end to end:

## Actions & Governance
| Tool | Risk | Default status | Resource filters | Negative test case |
| --- | --- | --- | --- | --- |
```

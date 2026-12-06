# Plugin architecture

Normative sources: `doc/plugins/PLUGIN_SPEC.md`, `packages/shared/src/types/plugin.ts`,
`packages/plugins/sdk/README.md`.

## 1. Manifest v1

```ts
interface PaperclipPluginManifestV1 {
  id: string;                 // "acme.linear-sync", lowercase + dots/hyphens/underscores
  apiVersion: 1;
  version: string;            // semver
  displayName: string;        // <= 100 chars
  description: string;        // <= 500 chars
  author: string;             // <= 200 chars
  categories: Array<"connector" | "workspace" | "automation" | "ui">;
  minimumHostVersion?: string;
  minimumPaperclipVersion?: string;   // legacy alias
  capabilities: PluginCapability[];
  agentLifecycle?: true;
  workspaceProvider?: { modes; strategies; finalizationVersion?; … };
  resourceLifecycle?: Array<"agent" | "project" | "agent_runtime">;
  aiConnectionRouter?: { name: string; description: string };
  entrypoints: { worker: string; ui?: string };
  instanceConfigSchema?: JsonSchema;
  jobs?: PluginJobDeclaration[];
  webhooks?: PluginWebhookDeclaration[];
  tools?: PluginToolDeclaration[];
  apps?: AppDefinition[];
  database?: PluginDatabaseDeclaration;
  apiRoutes?: PluginApiRouteDeclaration[];
  environmentDrivers?: PluginEnvironmentDriverDeclaration[];
  agents?: PluginManagedAgentDeclaration[];
  ui?: { slots: PluginUiSlotDeclaration[] };
}
```

`entrypoints.worker` is required; `entrypoints.ui` is required when `ui.slots` is declared. The package
also declares `paperclipPlugin.manifest`, `.worker`, and `.ui` paths in `package.json` so the host can load
built output.

## 2. Capabilities

Declared in `packages/shared/src/constants.ts` (`PLUGIN_CAPABILITIES`), grouped as:

- **Read** — `companies.read`, `projects.read`, `project.workspaces.read`, `execution.workspaces.read`,
  `issues.read`, `issue.relations.read`, `issue.subtree.read`, `issue.comments.read`,
  `issue.interactions.read`, `issue.attachments.read`, `approvals.read`, `issue.documents.read`,
  `agents.read`, `goals.read`, `activity.read`, `costs.read`, `issues.orchestration.read`,
  `access.members.read`, `access.invites.read`, `authorization.*.read`, `database.namespace.read`.
- **Write** — `issues.create|update|checkout|wakeup`, `issue.relations.write`, `issue.documents.write`,
  `issue.comments.create`, `issue.interactions.create|respond`, `approvals.respond`, `projects.managed`,
  `routines.managed`, `skills.managed`, `agents.pause|resume|invoke|managed`,
  `access.members.write`, `access.invites.write`, `authorization.grants.write`,
  `authorization.policies.write`, `activity.log.write`.
- **Sessions** — `agent.sessions.create|list|send|close`.
- **Runtime/integration** — `events.subscribe|emit`, `jobs.schedule`, `webhooks.receive`,
  `api.routes.register`, `http.outbound`, `secrets.read-ref`, `environment.drivers.register`,
  `local.folders`, `database.namespace.migrate|write`, `external.objects.*`,
  `ai.connections.route`, `metrics.write`, `telemetry.track`.
- **Agent tools/connectors** — `agent.tools.register`, `connectors.provide`.
- **UI** — `instance.settings.register`, `ui.page.register`, `ui.detailTab.register`,
  `ui.dashboardWidget.register`, `ui.sidebar.register`, `ui.commentAnnotation.register`,
  `ui.action.register`.

The host validates every call against the manifest (`plugin-capability-validator.ts`). Unused grants are a
review failure.

## 3. Worker runtime

`definePlugin({ setup, … })` returns the default export. The host imports the module, calls `setup(ctx)`,
and dispatches events, jobs, webhooks, UI data, and actions to registered handlers.

`PluginContext` surface:

| Client | Purpose |
| --- | --- |
| `config` | Resolved operator config for a company |
| `localFolders` | Trusted, company-scoped local folders |
| `events` | Subscribe/emit domain events |
| `jobs` | Register scheduled job handlers |
| `launchers` | UI entry points |
| `db` | Plugin-owned database namespace |
| `http` | Outbound HTTP with host egress policy |
| `secrets` | Resolve secret references (never raw values) |
| `activity` | Activity log entries |
| `state` | Scoped key/value state |
| `entities` | Plugin-owned entity records |
| `projects`, `executionWorkspaces` | Metadata reads |
| `routines`, `skills` | Managed resources |
| `companies`, `agents`, `issues`, `approvals`, `goals`, `costs`, `access`, `authorization` | Domain clients |
| `logger` | Structured, retained logs |

Events are domain events (`issue.created`, …) delivered at least once; make handlers idempotent.

## 4. UI slots

Slot types (`PLUGIN_UI_SLOT_TYPES`): `page`, `detailTab`, `taskDetailView`, `dashboardWidget`,
`sidebar`, `routeSidebar`, `sidebarPanel`, `projectSidebarItem`, `globalToolbarButton`, `appShellOverlay`,
`organizationSwitcher`, `toolbarButton`, `contextMenuItem`, `commentAnnotation`,
`commentContextMenuItem`, `settingsPage`, `companySettingsPage`.

A slot declaration names `type`, `id`, `displayName`, `exportName`, and optionally accepted entity types.
The UI bundle exports React components; data arrives through the plugin bridge
(`/api/plugins/:pluginId/bridge/data|action|stream/:channel`). Reserved company route segments
(`dashboard`, `issues`, `agents`, …) cannot be claimed by plugin pages.

## 5. Storage

- `plugin_state` — scoped state (`scopeKind`, `scopeId`, `stateKey`), with host size limits.
- `plugin_entities` — plugin-owned records with typed indexes.
- `plugin_database` — restricted namespace (`schema` mode) with plugin-run migrations.
- `plugin_config` — resolved operator configuration.
- `plugin_jobs`, `plugin_webhooks`, `plugin_logs`, `plugin_managed_resources`,
  `plugin_lifecycle_*` — host bookkeeping.
- `plugins`, `plugin_company_settings`, `plugin_connector_legacy_access`.

Never store credentials or large blobs in state; use secrets references and external object providers.

## 6. Jobs, webhooks, tools, connectors

- **Jobs** (`jobs.schedule`): declare `jobKey`, `displayName`, optional `description`, and optional cron
  `schedule`; register the same `jobKey` with `ctx.jobs.register`. The scheduler
  (`plugin-job-coordinator.ts`, `plugin-job-scheduler.ts`) owns timing, overlap, and durable work. The
  manifest accepts no interval, timeout, or payload fields.
- **Webhooks** (`webhooks.receive`): declare `endpointKey`, `displayName`, and optional `description`; the
  host verifies the signature before dispatch and records delivery at
  `/api/plugins/:pluginId/webhooks/:endpointKey`. Manifest declarations carry no methods or auth mode.
- **Agent tools** (`agent.tools.register`): declared in the manifest, executed through
  `plugin-tool-registry.ts` / `plugin-tool-dispatcher.ts`. Tool results are untrusted model input; bound
  size and sanitize.
- **Connectors** (`connectors.provide`): declare app definitions; a declaration grants no tools until a
  connection is installed for an agent or the company.
- **Workspace/environment providers**: implement the typed contracts exported by the SDK
  (`workspace-provider.ts`, `environment-*`), including stop/recovery semantics and terminal error flags.

## 7. Lifecycle

Install → enable → (config test) → running → disable → uninstall. Host services: `plugin-loader.ts`,
`plugin-registry.ts`, `plugin-worker-manager.ts`, `plugin-host-services.ts`, `plugin-lifecycle.ts`,
`plugin-install-guard.ts`, `plugin-manifest-validator.ts`, `plugin-runtime-sandbox.ts`.

Hooks include setup, config validation/change, enable/disable, uninstall cleanup, health check, and
resource lifecycle (`onResourceLifecycle`) with durable acknowledgements and cursors. A disabled plugin
receives no events, jobs, or UI requests.

## 8. Limits and safety

- Worker code is trusted but sandboxed; the host enforces timeouts, memory/response bounds, and egress.
- Worker↔host RPC is capability-checked on every call (`worker-rpc-host.ts`); the UI bridge never grants
  more than the manifest.
- Data is company-scoped. A missing `companyId` is a bug, not a default.
- Outbound HTTP honors the host's egress policy; redirects and private addresses are restricted.
- Logs are retained and truncated (`plugin-log-retention.ts`); do not log payloads with PII or secrets.

---
name: paperclip-plugins
description: >-
  Build, install, debug, or review a Paperclip plugin: v1 manifest, capabilities,
  worker `definePlugin` context, state/entities/db namespace, events, jobs,
  webhooks, agent tools and connectors, UI slots, plugin API routes, workspace
  and environment provider contracts, local dev loop, and lifecycle. Use when
  extending Paperclip without editing core.
  Trigger paths: `packages/plugins/`, `server/src/routes/plugins.ts`, `server/src/services/plugin-loader.ts`.
---

# Paperclip Plugins

A plugin is a trusted, company-scoped extension with a v1 manifest, a worker entrypoint, optional UI
bundle, and host-enforced capabilities. Plugins extend Paperclip; they never modify core.

## Purpose and scope

This skill covers the plugin SDK, manifest, host services, packaging, and install/debug loop. It defers
adapter packaging to `paperclip-adapters`, sandbox provider specifics to `paperclip-agent-runtime`, and
permission policy to `paperclip-governance`.

## Activation and collaboration

Load this skill when authoring a plugin, adding a UI slot or agent tool, debugging worker startup or
capability errors, or reviewing a plugin's manifest and storage usage. Load `paperclip-agent-runtime`
when the plugin implements a workspace or environment driver. Read
[references/plugin-architecture.md](references/plugin-architecture.md) for the host contract and
[references/plugin-authoring.md](references/plugin-authoring.md) for the build/install/test loop.

## Verified source map

```text
packages/plugins/sdk/src/                    SDK: definePlugin, types, protocol, ui, testing,
                                             bundlers, dev-server, worker-rpc-host
packages/plugins/sdk/README.md               SDK surface + host RPC rules
packages/plugins/examples/                   reference plugins (file-browser, smoke, …)
packages/plugins/create-paperclip-plugin/    `plugin init` scaffolder
packages/plugins/plugin-llm-wiki/            full production-shaped plugin
packages/plugins/sandbox-providers/          environment driver plugins
packages/shared/src/types/plugin.ts          manifest, capability, slot, route declarations
packages/shared/src/constants.ts             PLUGIN_CAPABILITIES (1505), PLUGIN_UI_SLOT_TYPES (1669)
packages/db/src/schema/plugin*.ts            plugins, config, state, entities, jobs, logs,
                                             database, webhooks, managed resources
server/src/routes/plugins.ts                 list/install/enable/config/jobs/webhooks/bridge
server/src/services/plugin-*.ts              loader, registry, worker manager, capability
                                             validator, host services, job coordinator, workspaces
doc/plugins/PLUGIN_SPEC.md                   normative spec
doc/plugins/PLUGIN_AUTHORING_GUIDE.md        authoring guide
doc/plugins/LOCAL_PLUGIN_DEVELOPMENT.md      local dev loop
ui/src/plugins/                             UI slot host/bridge
```

## Verified commands

```bash
npx paperclipai plugin init @acme/my-plugin
npx paperclipai plugin list
npx paperclipai plugin examples
npx paperclipai plugin install <package-or-directory>
npx paperclipai plugin inspect <pluginKey>
npx paperclipai plugin enable <pluginKey>
npx paperclipai plugin disable <pluginKey>
npx paperclipai plugin uninstall <pluginKey>
pnpm --filter @paperclipai/plugin-sdk ensure-build-deps
pnpm --filter @paperclipai/plugin-my-plugin build
pnpm --filter @paperclipai/plugin-my-plugin test
pnpm --filter @paperclipai/plugin-my-plugin typecheck
npx paperclip-plugin-dev-server --root . --ui-dir dist/ui --port 4177
```

## Execution workflow

1. Pick the closest example (`packages/plugins/examples/*` or `packages/plugins/plugin-llm-wiki/`) rather
   than starting blank. Scaffold with `plugin init`.
2. Write the manifest first: id, apiVersion `1`, version, displayName, description, author, categories,
   **only the capabilities you use**, entrypoints, and declarations for jobs, webhooks, tools, slots,
   database, API routes, or providers.
3. Implement the worker with `definePlugin({ async setup(ctx) { … } })` using `ctx.events`, `ctx.jobs`,
   `ctx.state`, `ctx.entities`, `ctx.db`, `ctx.http`, `ctx.secrets`, `ctx.activity`, and the typed
   domain clients.
4. Add the UI only if the manifest declares slots; export components by `exportName` and fetch data
   through the plugin bridge.
5. Build with the package's esbuild/rollup config, then install locally and inspect health/logs.
6. Test with `@paperclipai/plugin-sdk/testing` harnesses and the package's Vitest config.
7. Bump `version` and document config/state migrations before publishing or upgrading.

## Guardrails and verification

- **Least privilege.** Every capability is a security boundary. Do not declare a capability "for later";
  the host enforces it at runtime, and review will reject unused grants.
- **The host authorizes, the plugin never does.** Do not accept plugin-supplied identity as proof of
  access. Human-attributed writes and approval decisions require the host's re-verification.
- **No secrets in state, entities, logs, or UI payloads.** Store secret *references* and resolve via
  `ctx.secrets.resolve`.
- **No core edits.** A plugin cannot add core routes, shadow host pages, or import server internals. Plugin
  API routes are JSON-only (plus declared WebSocket transport) under `/api/plugins/:pluginId/api/*` and
  cannot claim reserved company route segments.
- **Own your schema only.** `ctx.db` / migrations touch only the plugin's database namespace. Never run
  cross-tenant queries or read another plugin's tables.
- **Idempotency.** Jobs, webhooks, and event handlers can retry or duplicate. Key work on delivery/run IDs
  and make writes idempotent.
- **Bounded work.** Respect worker timeouts, payload/response size limits, and the scheduler. Long work
  belongs in a job, not an event handler.
- **UI is untrusted too.** Slot code runs in the host app; sanitize content, never inject HTML, and use
  the typed bridge rather than direct API calls with elevated credentials.
- **Manifest compatibility.** Keep `apiVersion: 1` unless the spec changes; honor `minimumHostVersion`.
- **Verification.** Report which checks ran: package build/test/typecheck, local install health, and UI
  slot inspection. A passing build does not prove the plugin works against a live company.

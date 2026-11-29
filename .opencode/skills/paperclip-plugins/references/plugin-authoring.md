# Plugin authoring workflow

Companion docs: `doc/plugins/PLUGIN_AUTHORING_GUIDE.md`,
`doc/plugins/LOCAL_PLUGIN_DEVELOPMENT.md`, `packages/plugins/sdk/README.md`.

## 1. Scaffold

```bash
npx paperclipai plugin init @acme/my-plugin \
  --template connector --category connector \
  --display-name "My Plugin" --description "What it does"
```

Options: `--output <dir>`, `--template default|connector|workspace|environment`,
`--category connector|workspace|automation|ui|environment`, `--sdk-path <path>` for a local SDK.
The scaffolder is `packages/plugins/create-paperclip-plugin/`.

Study a real plugin before writing code:

- `packages/plugins/examples/plugin-file-browser-example/` — storage/UI.
- `packages/plugins/examples/plugin-authoring-smoke-example/` — minimal manifest + dashboard widget.
- `packages/plugins/plugin-llm-wiki/` — managed routines, skills, agents, project workspace, migrations,
  jobs, and tests.

## 2. Project layout

```text
my-plugin/
  package.json         # name, type: module, paperclipPlugin paths, scripts
  tsconfig.json
  esbuild.config.mjs   # worker + UI bundle
  vitest.config.ts
  src/
    manifest.ts        # PaperclipPluginManifestV1
    worker.ts          # definePlugin({ setup })
    ui/
      index.tsx        # slot components by exportName
  migrations/          # optional plugin DB migrations
  skills/              # optional managed skills shipped by the plugin
  tests/
```

`package.json` essentials:

```json
{
  "name": "@acme/plugin-my-plugin",
  "type": "module",
  "paperclipPlugin": {
    "manifest": "./dist/manifest.js",
    "worker": "./dist/worker.js",
    "ui": "./dist/ui/"
  },
  "scripts": {
    "prebuild": "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps",
    "build": "node ./esbuild.config.mjs",
    "dev": "node ./esbuild.config.mjs --watch",
    "dev:ui": "paperclip-plugin-dev-server --root . --ui-dir dist/ui --port 4177",
    "test": "vitest run --config ./vitest.config.ts",
    "typecheck": "pnpm --filter @paperclipai/plugin-sdk ensure-build-deps && tsc --noEmit"
  }
}
```

## 3. Manifest and worker

```ts
import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "acme.my-plugin",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "My Plugin",
  description: "Syncs issues with Acme",
  author: "Acme",
  categories: ["connector"],
  capabilities: [
    "events.subscribe",
    "plugin.state.read",
    "plugin.state.write",
    "secrets.read-ref",
    "http.outbound",
    "jobs.schedule",
  ],
  jobs: [
    {
      jobKey: "nightly-sync",
      displayName: "Nightly sync",
      schedule: "0 2 * * *",
    },
  ],
  entrypoints: { worker: "./dist/worker.js" },
};
export default manifest;
```

```ts
import { definePlugin, type EnvSecretRefBinding } from "@paperclipai/plugin-sdk";

function readSecretRef(value: unknown, configPath: string): EnvSecretRefBinding {
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { type?: unknown }).type !== "secret_ref" ||
    typeof (value as { secretId?: unknown }).secretId !== "string"
  ) {
    throw new Error(`${configPath} must be a secret_ref object`);
  }
  return value as EnvSecretRefBinding;
}

export default definePlugin({
  async setup(ctx) {
    ctx.logger.info("my-plugin starting");
    ctx.events.on("issue.created", async (event) => {
      const companyId = event.companyId;
      const config = await ctx.config.get(companyId);
      // ctx.config.get() returns Record<string, unknown>; narrow before resolving.
      const tokenRef = readSecretRef(config.tokenRef, "tokenRef");
      const token = await ctx.secrets.resolve(tokenRef, { companyId, configPath: "tokenRef" });
      const payload = event.payload;
      if (typeof payload !== "object" || payload === null) return;
      const title = "title" in payload ? payload.title : undefined;
      if (typeof title !== "string") return;
      await ctx.http.fetch("https://api.example.com/issues", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ title }),
      });
    });
    ctx.jobs.register("nightly-sync", async (job) => {
      ctx.logger.info("nightly-sync", { runId: job.runId });
    });
    ctx.data.register("sync-health", async ({ companyId }) => {
      return { lastSync: await ctx.state.get({ scopeKind: "company", scopeId: companyId, stateKey: "last-sync" }) };
    });
  },
});
```

Matching company config:

```json
{
  "tokenRef": {
    "type": "secret_ref",
    "secretId": "3f1c2a6e-8b7d-4c2f-9a51-0e6d4b2c7a10",
    "version": "latest"
  }
}
```

`ctx.secrets.resolve` accepts the shared `EnvSecretRefBinding` object
(`packages/shared/src/types/secrets.ts`); legacy string UUID references fail closed. Declare `tokenRef`
with that object shape in `instanceConfigSchema` so operators cannot save a plaintext string.

## 4. Local dev loop

1. Build the SDK once: `pnpm --filter @paperclipai/plugin-sdk ensure-build-deps`.
2. Build the plugin: `pnpm --filter @paperclipai/plugin-my-plugin build`.
3. Run the UI dev server when iterating on slots:
   `npx paperclip-plugin-dev-server --root . --ui-dir dist/ui --port 4177`.
4. Install into the running instance:
   `npx paperclipai plugin install ./my-plugin` (or with `--local`).
5. Inspect: `npx paperclipai plugin inspect acme.my-plugin`, then
   `npx paperclipai plugin health acme.my-plugin` and `plugin logs acme.my-plugin`.
6. Set config: `paperclipai plugin config acme.my-plugin`, then
   `paperclipai plugin config:test acme.my-plugin`.
7. Trigger work: `paperclipai plugin job:trigger acme.my-plugin nightly-sync`,
   `paperclipai plugin webhook acme.my-plugin <endpointKey>`, or `plugin tool:execute`.
8. Rebuild and `paperclipai plugin upgrade acme.my-plugin` after code changes; disable before debugging.

The bundled examples can be installed directly:
`npx paperclipai plugin examples` prints local paths.

## 5. Testing

`@paperclipai/plugin-sdk/testing` exports:

- `createTestHarness()` — host context, capabilities, event/job dispatch.
- `createEnvironmentTestHarness()`, `createFakeEnvironmentDriver()` — environment driver flows.
- Assertions: `filterEnvironmentEvents`, `assertEnvironmentEventOrder`, `assertLeaseLifecycle`,
  `assertWorkspaceRealizationLifecycle`, `assertExecutionLifecycle`, `assertEnvironmentError`.

Tests live beside the plugin (`vitest.config.ts`), and should cover: manifest validation, capability
denials, event idempotency, job failures/retries, config validation, and UI data handlers.

## 6. Installing and publishing

- Local path install is for development; it is registered in the instance's plugin table with a local
  source and can be upgraded in place.
- npm install resolves a published version; pin with `--version`.
- `paperclipai plugin target` shows which Paperclip instance an install will hit before you confirm.
- Uninstall (`plugin uninstall <key>`) removes the registration; plugin-owned data cleanup is governed by
  the host contract — never assume your uninstall hook can reach core data.
- Version bumps must respect `minimumHostVersion`; breaking manifest or state changes require a migration
  and a version bump.

## 7. Review checklist

- [ ] Manifest id lowercase and globally unique; `apiVersion: 1`.
- [ ] Capabilities exactly match used host services.
- [ ] Worker `setup` is fast; long work is in jobs.
- [ ] Event/job/webhook handlers are idempotent.
- [ ] No secrets in state/logs/UI; only secret refs.
- [ ] Plugin DB namespace only; migrations reversible or explicitly non-reversible.
- [ ] UI slots declared in manifest and exported by `exportName`.
- [ ] Plugin API routes declared with method/path/auth/capability; no reserved segments.
- [ ] Uninstall/disable paths clean up timers and external resources.
- [ ] Build, typecheck, tests, and a local install health check pass.

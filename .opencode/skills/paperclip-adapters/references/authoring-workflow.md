# Adapter authoring workflow

## 1. Choose built-in or external

| | Built-in | External |
| --- | --- | --- |
| Source | `packages/adapters/<name>/` | Separate npm package or local directory |
| Distribution | Ships with Paperclip | Published independently |
| Registration | Three registries, static imports | Loaded at startup by the plugin loader |
| UI parser | Static import | Dynamic `ui-parser.ts` from the API |
| Best for | Core harnesses maintained with Paperclip | Third-party, internal, or fast-moving harnesses |

`docs/adapters/creating-an-adapter.md` recommends external for most new integrations;
`docs/adapters/external-adapters.md` is the standalone guide.

## 2. Package layout (built-in)

```text
packages/adapters/<name>/
  package.json        # exports ".", "./server", "./ui", "./cli"
  tsconfig.json
  src/
    index.ts          # dependency-free metadata: type, label, models, doc,
                      # and (for external) re-export createServerAdapter
    server/
      index.ts        # createServerAdapter + server exports
      execute.ts      # execution
      parse.ts        # output parsing
      test.ts         # environment diagnostics
    ui/
      index.ts        # UIAdapterModule (built-in)
      config-fields.tsx
      parse-stdout.ts # transcript parser
    cli/
      index.ts        # CLI formatter
```

Package exports (see `packages/adapters/claude-local/package.json`):

```json
{
  "exports": {
    ".": "./src/index.ts",
    "./server": "./src/server/index.ts",
    "./ui": "./src/ui/index.ts",
    "./cli": "./src/cli/index.ts"
  }
}
```

## 3. External package layout

```text
my-adapter/
  package.json
  tsconfig.json
  src/
    index.ts        # metadata + export { createServerAdapter } from "./server/index.js"
    server/
      index.ts      # createServerAdapter()
      execute.ts
      parse.ts
      test.ts
    ui-parser.ts    # self-contained transcript parser
```

Package fields that matter:

| Field | Purpose |
| --- | --- |
| `type: "module"` | ESM |
| `exports["."]` | Must export `createServerAdapter` |
| `exports["./server"]` | Optional server subpath |
| `exports["./ui-parser"]` | Self-contained parser module |
| `paperclip.adapterUiParser` | Parser contract version (`"1.0.0"`) |
| `files: ["dist"]` | Publish only built output |

## 4. Metadata (`src/index.ts`)

```ts
export const type = "my_agent";        // snake_case, globally unique
export const label = "My Agent";
export const models = [{ id: "model-a", label: "Model A" }];
export const agentConfigurationDoc = `# my_agent configuration
Use when: …
Don't use when: …
Core fields: …
`;
export { createServerAdapter } from "./server/index.js";
```

Keep this file free of heavy dependencies: all three consumers import it.

## 5. Execution (`src/server/execute.ts`)

1. Read config with the safe helpers from `@paperclipai/adapter-utils` (`asString`, `asNumber`, …).
2. Build the environment with `buildPaperclipEnv(agent)` plus run context variables.
3. Resolve session state from `runtime.sessionParams`.
4. Render the prompt with `renderTemplate(template, data)`.
5. Spawn with `runChildProcess(cmd, opts)` or call `fetch()` for HTTP harnesses.
6. Parse stdout/stderr incrementally and call `onLog`.
7. Parse usage, cost, session state, and errors; return a complete `AdapterExecutionResult`.
8. Handle unknown-session errors by retrying fresh once and setting `clearSession: true`.
9. Honor `ctx.signal`; settle provider work before returning.

Helpers live in `@paperclipai/adapter-utils/server-utils`:
`runChildProcess`, `buildPaperclipEnv`, `renderTemplate`.

## 6. Registration (built-in)

1. **Server**: import the `execute`, `testEnvironment`, `sessionCodec`, skill hooks, config schema, and
   metadata in `server/src/adapters/registry.ts`; register the module in the built-in list. Add the type to
   `server/src/adapters/builtin-adapter-types.ts`.
2. **UI**: add `ui/src/adapters/<name>/` with `ConfigFields`, a transcript parser, and a
   `UIAdapterModule`; register it in `ui/src/adapters/registry.ts`.
3. **CLI**: add a `CLIAdapterModule` in `cli/src/adapters/registry.ts` that maps the type to
   `formatStdoutEvent`.
4. Add the workspace dependency to `ui/package.json` and `cli/package.json` where needed; run
   `pnpm install` to update the lockfile.
5. Add docs: `docs/adapters/<name>.md` and a row in `docs/adapters/overview.md`.

External adapters register at startup through `server/src/adapters/plugin-loader.ts`; install with the
adapter manager or `paperclipai adapter install` (JSON payload to `/api/adapters/install`).

## 7. UI module (built-in)

`UIAdapterModule` (`ui/src/adapters/types.ts`) needs:

- `type`, `label`
- `ConfigFields: ComponentType<AdapterConfigFieldsProps>`
- `buildAdapterConfig(values, context?)`
- `parseStdoutLine(line, ts)` and optionally `createStdoutParser()`

`AdapterConfigFieldsProps` includes `section`, `mode`, `values`/`set`, `config`/`eff`/`mark`, `models`,
`managedSandboxOnly`, and harness options. Follow an existing adapter's `config-fields.tsx` rather than
inventing form plumbing.

## 8. Verification

From the adapter package:

```bash
pnpm --filter @paperclipai/adapter-<name> typecheck
pnpm --filter @paperclipai/adapter-<name> build
pnpm exec vitest run packages/adapters/<name>/src
```

From the repo:

```bash
pnpm -r typecheck
pnpm check:no-git-push
pnpm check:module-boundaries
pnpm verify
```

For a real harness, also run the adapter's environment test through the API/UI
(`/api/companies/:companyId/adapters/:type/test-environment`) on the same host/target an agent will use.
A successful build does not prove the CLI is installed, authenticated, or parsing correctly.

## 9. Review checklist

- [ ] `type` is unique, snake_case, and added to `BUILTIN_ADAPTER_TYPES` only if built-in.
- [ ] `execute` settles on cancellation and returns a complete result.
- [ ] Usage/cost basis is honest (`usageBasis`).
- [ ] Session codec stores no secrets and no prompt content.
- [ ] Environment test returns actionable checks, not a bare pass/fail.
- [ ] Capability flags match reality; no faked skills support.
- [ ] UI and CLI read the registry, not a hardcoded type list.
- [ ] No `git push`, no remote assumption, restore failures propagate.
- [ ] Docs and tests updated.

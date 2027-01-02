# Adding and testing CLI commands

## 1. Choose the file

| Kind | Location | Registration |
| --- | --- | --- |
| API client domain | `cli/src/commands/client/<domain>.ts` | `register<Domain>Commands(program)` called from `cli/src/index.ts` |
| Local/operator | `cli/src/commands/<name>.ts` | `.command("<name>")` chain in `cli/src/index.ts` |
| Shared helper | `cli/src/commands/client/common.ts` or `cli/src/client/` | imported |

Do not add a one-off command inside `index.ts` if it belongs to an existing domain group.

## 2. Skeleton (API client command)

```ts
import type { Command } from "commander";
import {
  addCommonClientOptions,
  apiPath,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
} from "./common.js";

interface WidgetListOptions extends BaseClientOptions {
  limit?: string;
}

export function registerWidgetCommands(program: Command): void {
  const widget = program.command("widget").description("Widget operations");

  addCommonClientOptions(
    widget
      .command("list")
      .description("List widgets")
      .option("--limit <n>", "Maximum rows"),
    { includeCompany: true },
  ).action(async (opts: WidgetListOptions) => {
    try {
      const ctx = resolveCommandContext(opts, { requireCompany: true });
      const rows = await ctx.api.get(
        apiPath`/api/companies/${ctx.companyId}/widgets`,
      );
      printOutput(rows, { json: ctx.json });
    } catch (err) {
      handleCommandError(err);
    }
  });
}
```

Then call `registerWidgetCommands(program)` in `cli/src/index.ts`.

Notes:

- `addCommonClientOptions` also adds `--run-id`, `--data-dir`, `--context`, `--profile`, `--api-base`,
  `--api-key`, `--json`. Do not re-add them.
- For destructive actions, require explicit confirmation or a `--yes` flag; see `skills reset/remove`.
- For JSON payloads, follow the existing `--payload-json` convention and parse with the shared helpers.
- For file content, support `--body-file -`/stdin to keep content out of shell history.
- Use `apiPath` for any user-supplied path segment.

## 3. Skeleton (local command)

```ts
program
  .command("doctor")
  .description("Run diagnostic checks")
  .option("-c, --config <path>", "Path to config file")
  .option("-d, --data-dir <path>", "Paperclip data directory root")
  .option("--repair", "Attempt repairs automatically")
  .action(async (opts) => {
    await doctor(opts);
  });
```

Local commands may read config/filesystem and spawn processes, but still must not read the database
directly when an API path exists.

## 4. Auth and context

Resolution order: flags → explicit context profile → stored board credential → config defaults.

- Board auth is browser-approved; the stored credential is scoped to the API base.
- `PAPERCLIP_API_KEY`, `PAPERCLIP_API_URL`, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_RUN_ID` are honored.
- `--run-id` is required for run-scoped agent mutations (checkout/release/interactions/in-progress).
- Never log the resolved token, even at debug level.

## 5. Output and exit codes

- `printOutput(data, { json: ctx.json })` for all normal output.
- Human formatters should degrade gracefully for empty lists and partial data.
- `handleCommandError` exits non-zero and prints a concise message; do not catch and continue after a
  failed write.
- Keep JSON shapes stable: scripts and tests depend on them.

## 6. Testing

```bash
pnpm exec vitest run --config cli/vitest.config.ts cli/src/__tests__/<file>.test.ts
pnpm --filter paperclipai typecheck
pnpm --filter paperclipai build
```

Pattern for a parity/registration test (from `cli/src/__tests__/access-parity.test.ts`):

```ts
import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerWidgetCommands } from "../commands/client/widget.js";

function createProgram() {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerWidgetCommands(program);
  return program;
}

async function run(args: string[]) {
  await createProgram().parseAsync(
    [...args, "--api-base", "http://localhost:3100", "--api-key", "board-token"],
    { from: "user" },
  );
}
```

Stub `fetch` and assert the requested URL/method/body, not just that the command exits. Cover:

- command and option registration (so a removed flag fails a test);
- company scoping and `--run-id` propagation;
- JSON vs human output;
- error paths (`ApiRequestError`, `ApiConnectionError`) and exit codes;
- secret redaction (token not present in captured output).

## 7. Documentation and release

- Update `doc/CLI.md` in the same change: command group, required flags, example, and security notes.
- If the command mirrors a route, keep it consistent with `server/src/routes/<domain>.ts`.
- Packaging is root-level (`scripts/build-npm.sh`, `scripts/release.sh`); the CLI version lives in
  `cli/src/version.ts`. A behavior change that scripts depend on needs a version bump and release note.
- `pnpm verify` is the final gate; report any lane that could not run.

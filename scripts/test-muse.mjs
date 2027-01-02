#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Same isolation as the Grok self-test. The server suites must use the
// disposable PostgreSQL owner even in a shell configured for a live campaign.
const cwd = fileURLToPath(new URL("..", import.meta.url));
const env = { ...process.env };
for (const key of [
  "DATABASE_URL", "PAPERCLIP_TEST_DATABASE_URL", "PAPERCLIP_TEST_POSTGRES_ADMIN_URL",
  "PAPERCLIP_MUSE_CONTROL_TEST_DATABASE_URL", "PAPERCLIP_DOT_DAYTONA_LIVE",
  "PAPERCLIP_RUNTIME_SELECTION_TEST_DATABASE_URL",
  "PAPERCLIP_MUSE_CONTACT_NORMAL_TEST_DATABASE_URL", "PAPERCLIP_MUSE_CONTACT_ACCEPTANCE_PATH",
  "PAPERCLIP_MUSE_PICKUP_BENCHMARK",
  "PAPERCLIP_CLOUD_STACK_ID",
]) delete env[key];

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || !["--chaos", "--recovery", "--workflow", "--performance"].includes(args[0]))) {
  console.error("Usage: node scripts/test-muse.mjs [--chaos | --recovery | --workflow | --performance]");
  process.exit(2);
}
function run(command, ...args) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const integration = ["server/src/__tests__/muse-control.test.ts"];
const suites = [
  ...integration,
  "packages/shared/src/muse-protocol.test.ts",
  "server/src/__tests__/muse-qualification-routes.test.ts",
  "server/src/services/muse-maintenance.test.ts",
  "server/src/__tests__/fast-responses.test.ts",
  "server/src/__tests__/native-workspace-sync.test.ts",
  "server/src/services/execution-projection-external-provider.test.ts",
  "ui/src/components/new-agent/ExternalAgentInviteDialog.test.tsx",
  "ui/src/lib/muse-invitation-draft.test.ts",
  "ui/src/components/TaskChatThread.test.tsx",
];
console.log("Local Muse tests with a scripted peer. No personal Muse or Cloud connection.");
if (args[0] === "--performance") {
  env.PAPERCLIP_MUSE_PICKUP_BENCHMARK = "1";
  run("pnpm", "exec", "vitest", "run", ...integration, "--retry=0", "--silent=false",
    "--testNamePattern=compares warm OAuth mailbox pickup|delivers cross-replica Muse acceptance");
  process.exit(0);
}
if (args[0] === "--workflow") {
  run(process.execPath, "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/scripts/muse-runner-lab.ts");
  process.exit(0);
}
if (args[0] === "--recovery") {
  run(process.execPath, "cli/node_modules/tsx/dist/cli.mjs", "scripts/test-muse-postgres.ts", "--recovery");
  process.exit(0);
}
for (const version of ["v9", "v10", "v11"]) {
  run("python3", "server/src/__tests__/fixtures/muse-client-contract.py", `server/src/services/scripts/${version}/client.py`);
}
run(process.execPath, "--test", "scripts/smoke/muse-qualification-report.test.mjs", "scripts/smoke/muse-qualification.test.mjs");
for (const seed of args.length ? [171, 619, 20261222] : [null]) {
  console.log(seed ? `Muse fault tests, shuffled order, seed ${seed}` : "Muse local qualification");
  const order = seed ? ["--sequence.shuffle.tests", `--sequence.seed=${seed}`] : [];
  // Runner has its own Vitest project and resolves its debug binary relative to the package.
  run("pnpm", "--filter", "@paperclipai/paperclip-runner", "exec", "vitest", "run",
    "src/drivers/muse/runnerd-muse-driver.test.ts", "--retry=0", ...order);
  const vitest = ["exec", "vitest", "run", "--maxWorkers=1", "--retry=0"];
  if (seed) {
    run(process.execPath, "cli/node_modules/tsx/dist/cli.mjs", "packages/db/src/test-postgres-command.ts",
      "--", "pnpm", ...vitest, ...integration, ...order);
  } else {
    // The large runtime-selection database needs a dedicated owner for cleanup.
    run(process.execPath, "cli/node_modules/tsx/dist/cli.mjs", "scripts/test-muse-postgres.ts", "--runtime");
    // Remaining suites own disposable embedded clusters when no admin URL is set.
    run("pnpm", ...vitest, ...suites);
  }
}

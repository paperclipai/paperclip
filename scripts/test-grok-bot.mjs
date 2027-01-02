#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Use the product suites, their real Runner and the existing PostgreSQL owner.
// Keep this command local even in a shell set up for a managed qualification.
const env = { ...process.env };
for (const key of [
  "PAPERCLIP_DOT_DAYTONA_LIVE",
  "PAPERCLIP_TEST_POSTGRES_ADMIN_URL",
  "PAPERCLIP_TEST_DATABASE_URL",
  "PAPERCLIP_DOT_RUNNER_TEST_DATABASE_URL",
  "PAPERCLIP_GROK_ROUTINE_TEST_DATABASE_URL",
]) delete env[key];

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--chaos")) {
  console.error("Usage: node scripts/test-grok-bot.mjs [--chaos]");
  process.exit(2);
}
const integration = [
  "server/src/__tests__/grok-direct-mcp.test.ts",
  "server/src/__tests__/grok-bot-routine.test.ts",
  "server/src/__tests__/dot-runner.test.ts",
  "server/src/__tests__/dot-runner-part-2.test.ts",
  "server/src/__tests__/dot-runner-part-3.test.ts",
  "server/src/__tests__/dot-runner-part-4.test.ts",
  "server/src/__tests__/dot-runner-part-5.test.ts",
];
const suites = [
  ...integration,
  "server/src/modules/external-agents/grok-direct-reads.test.ts",
  "server/src/modules/external-agents/grok-direct-writes.test.ts",
  "ui/src/lib/grok-bot-setup-prompt.test.ts",
  "server/src/services/grok-bot/webhook.test.ts",
  "server/src/__tests__/fast-responses.test.ts",
  "ui/src/components/GrokBotConnection.test.tsx",
  "ui/src/components/TaskChatThread.test.tsx",
];
for (const seed of args.length ? [171, 619, 20261221] : [null]) {
  console.log(seed ? `Grok fault tests, shuffled order, seed ${seed}` : "Grok local qualification");
  const result = spawnSync(process.execPath, [
    "cli/node_modules/tsx/dist/cli.mjs", "packages/db/src/test-postgres-command.ts", "--",
    "pnpm", "exec", "vitest", "run", "--maxWorkers=2", "--retry=0",
    ...(seed ? [...integration, "--sequence.shuffle.tests", `--sequence.seed=${seed}`] : suites),
  ], { cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

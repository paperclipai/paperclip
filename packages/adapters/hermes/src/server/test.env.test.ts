import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testEnvironment } from "./test.js";

// Fixture values only. The fake CLI records env key names, never values.
const SERVER_SECRETS = {
  DATABASE_URL: "fake-db",
  BETTER_AUTH_SECRET: "fake-auth-secret",
  GH_TOKEN: "fake-gh-token",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-claude-oauth",
};

interface RecordedSpawn {
  args: string[];
  keys: string[];
}

async function writeFakeHermes(root: string) {
  const capturePath = path.join(root, "spawns.jsonl");
  const commandPath = path.join(root, "fake-hermes");
  await fs.writeFile(commandPath, [
    `#!${process.execPath}`,
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, keys: Object.keys(process.env) }) + "\\n");`,
    "process.stdout.write(args[0] === \"--version\" ? \"hermes 1.2.3\\n\" : \"hello\\n\");",
    "",
  ].join("\n"), { mode: 0o755 });
  const readSpawns = async (): Promise<RecordedSpawn[]> =>
    (await fs.readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as RecordedSpawn);
  return { commandPath, readSpawns };
}

function expectNoServerSecrets(spawns: RecordedSpawn[]) {
  expect(spawns.length).toBeGreaterThan(0);
  for (const spawn of spawns) {
    for (const key of Object.keys(SERVER_SECRETS)) expect(spawn.keys).not.toContain(key);
    expect(spawn.keys).toContain("HOME");
  }
}

describe("Hermes probe environments", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-probe-env-"));
    vi.stubEnv("HOME", root);
    for (const [key, value] of Object.entries(SERVER_SECRETS)) vi.stubEnv(key, value);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("keeps the server environment out of the managed-connection chat probe", async () => {
    const { commandPath, readSpawns } = await writeFakeHermes(root);

    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_local",
      config: {
        command: commandPath,
        managedAiRouting: true,
        model: "custom/model",
        provider: "auto",
        env: { HERMES_HOME: root, GATEWAY_API_KEY: "fake-gateway-key" },
      },
    });

    expect(result.checks[0]?.code).toBe("hermes_hello_probe_passed");
    const spawns = await readSpawns();
    expect(spawns.map((spawn) => spawn.args[0])).toEqual(["chat"]);
    expectNoServerSecrets(spawns);
    expect(spawns[0]!.keys).toContain("GATEWAY_API_KEY");
    expect(spawns[0]!.keys).toContain("HERMES_HOME");
  });

  it("keeps the server environment out of the CLI version probes", async () => {
    const { commandPath, readSpawns } = await writeFakeHermes(root);

    await testEnvironment({
      companyId: "company-1",
      adapterType: "hermes_local",
      config: { command: commandPath },
    });

    const spawns = await readSpawns();
    expect(spawns.map((spawn) => spawn.args[0])).toEqual(["--version", "--version"]);
    expectNoServerSecrets(spawns);
  });
});

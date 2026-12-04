import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverPiModels } from "./models.js";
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

async function writeFakePi(root: string) {
  const capturePath = path.join(root, "spawns.jsonl");
  const commandPath = path.join(root, "fake-pi");
  await fs.writeFile(commandPath, [
    `#!${process.execPath}`,
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, keys: Object.keys(process.env) }) + "\\n");`,
    "if (args.includes(\"--list-models\")) process.stderr.write(\"provider  model  context\\nopenai  gpt-5.4-mini  128k\\n\");",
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
    expect(spawn.keys).toContain("GATEWAY_API_KEY");
    // Pi reads its login from ~/.pi/agent/auth.json, so HOME must still arrive.
    expect(spawn.keys).toContain("HOME");
  }
}

describe("Pi probe environments", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-probe-env-"));
    for (const [key, value] of Object.entries(SERVER_SECRETS)) vi.stubEnv(key, value);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("keeps the server environment out of every local environment-test spawn", async () => {
    const { commandPath, readSpawns } = await writeFakePi(root);

    await testEnvironment({
      companyId: "company-1",
      adapterType: "pi_local",
      config: {
        command: commandPath,
        cwd: root,
        model: "openai/gpt-5.4-mini",
        env: { GATEWAY_API_KEY: "fake-gateway-key" },
      },
      executionTarget: null,
      environmentName: null,
    } as never);

    const spawns = await readSpawns();
    expect(spawns.some((spawn) => spawn.args.includes("--list-models"))).toBe(true);
    expect(spawns.some((spawn) => spawn.args.includes("-p"))).toBe(true);
    expectNoServerSecrets(spawns);
  });

  it("keeps the server environment out of the model discovery spawn", async () => {
    const { commandPath, readSpawns } = await writeFakePi(root);

    const models = await discoverPiModels({
      command: commandPath,
      cwd: root,
      env: { GATEWAY_API_KEY: "fake-gateway-key" },
    });

    expect(models.map((model) => model.id)).toEqual(["openai/gpt-5.4-mini"]);
    const spawns = await readSpawns();
    expect(spawns.map((spawn) => spawn.args)).toEqual([["--list-models"]]);
    expectNoServerSecrets(spawns);
  });
});

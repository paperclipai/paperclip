import { mkdtemp, chmod, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readClaudeAuthStatus } from "./quota.js";

afterEach(() => vi.unstubAllEnvs());
it.skipIf(process.platform === "win32")("the quota CLI receives runtime context without ambient server authority", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "quota-env-"));
  try {
    const cli = path.join(dir, "claude");
    await writeFile(cli, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({loggedIn: process.env.SYNTHETIC_SERVER_SECRET === undefined && process.env.SYNTHETIC_MULTILINE === undefined && process.env.CLAUDE_CONFIG_DIR === '/synthetic/config'}));\n`);
    await chmod(cli, 0o700);
    vi.stubEnv("PATH", dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/synthetic/config");
    vi.stubEnv("SYNTHETIC_SERVER_SECRET", "synthetic-private-value");
    vi.stubEnv("SYNTHETIC_MULTILINE", "first\nPATH=synthetic-injection\nthird");
    expect(await readClaudeAuthStatus()).toEqual({ loggedIn: true, authMethod: null, subscriptionType: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

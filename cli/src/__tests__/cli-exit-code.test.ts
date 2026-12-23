import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const loader = new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
const cliEntry = fileURLToPath(new URL("../index.ts", import.meta.url));

describe("CLI exit code on failure", () => {
  it.each([
    { args: ["doctor"], message: "Config file not found" },
    { args: ["allowed-hostname", "dev.example.com"], message: "No config found" },
    { args: ["auth", "bootstrap-ceo"], message: "No config found" },
  ])(
    "$args exits 1 without a config file",
    ({ args, message }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-exit-code-"));
      try {
        const result = spawnSync(
          process.execPath,
          ["--import", loader, cliEntry, ...args, "--config", path.join(home, "missing", "config.json")],
          {
            encoding: "utf8",
            env: { ...process.env, HOME: home, USERPROFILE: home, PAPERCLIP_UPDATE_CHECK: "0" },
            timeout: 120_000,
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.stdout).toContain(message);
        expect(result.status, result.stderr).toBe(1);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
    150_000,
  );
});

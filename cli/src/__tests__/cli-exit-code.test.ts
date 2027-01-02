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

describe("CLI exit code with a config file", () => {
  function writeConfig(home: string, options: { deploymentMode: "local_trusted" | "authenticated"; connectionString?: string }) {
    const configPath = path.join(home, "config.json");
    const runtimeRoot = path.join(home, "runtime");
    const config = {
      $meta: { version: 1, updatedAt: "2026-03-10T00:00:00.000Z", source: "configure" },
      database: options.connectionString
        ? { mode: "postgres", connectionString: options.connectionString }
        : { mode: "embedded-postgres", embeddedPostgresDataDir: path.join(runtimeRoot, "db"), embeddedPostgresPort: 55432 },
      logging: { mode: "file", logDir: path.join(runtimeRoot, "logs") },
      server: {
        deploymentMode: options.deploymentMode,
        exposure: "private",
        host: "127.0.0.1",
        port: 3100,
        allowedHostnames: [],
        serveUi: true,
      },
      telemetry: { enabled: false },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    return configPath;
  }

  function runCli(args: string[], configPath: string, home: string, env: Record<string, string> = {}) {
    return spawnSync(
      process.execPath,
      ["--import", loader, cliEntry, ...args, "--config", configPath],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, PAPERCLIP_UPDATE_CHECK: "0", DATABASE_URL: "", ...env },
        timeout: 120_000,
      },
    );
  }

  it("doctor exits 0 with warnings and no failures", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-exit-code-"));
    try {
      // The config has no secrets key file yet, which doctor reports as a warning.
      const result = runCli(["doctor"], writeConfig(home, { deploymentMode: "local_trusted" }), home, {
        PAPERCLIP_HOME: path.join(home, ".paperclip"),
        PAPERCLIP_AGENT_JWT_SECRET: "test-secret",
        PAPERCLIP_SECRETS_MASTER_KEY: "",
        PAPERCLIP_SECRETS_MASTER_KEY_FILE: "",
        PAPERCLIP_IN_WORKTREE: "",
        PAPERCLIP_SERVICE_MANAGED: "1",
      });
      expect(result.error).toBeUndefined();
      expect(result.stdout).toContain("warnings");
      expect(result.stdout).not.toContain("failed");
      expect(result.status, result.stderr).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 150_000);

  it("bootstrap-ceo exits 0 when deployment mode is local_trusted", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-exit-code-"));
    try {
      const result = runCli(["auth", "bootstrap-ceo"], writeConfig(home, { deploymentMode: "local_trusted" }), home);
      expect(result.error).toBeUndefined();
      expect(result.stdout).toContain("local_trusted");
      expect(result.status, result.stderr).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("bootstrap-ceo exits 1 when the database cannot be reached in authenticated mode", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-exit-code-"));
    try {
      const configPath = writeConfig(home, {
        deploymentMode: "authenticated",
        connectionString: "postgres://paperclip:paperclip@127.0.0.1:1/paperclip",
      });
      const result = runCli(["auth", "bootstrap-ceo"], configPath, home);
      expect(result.error).toBeUndefined();
      expect(result.stdout).toContain("Could not create bootstrap invite");
      expect(result.status, result.stderr).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 150_000);
});

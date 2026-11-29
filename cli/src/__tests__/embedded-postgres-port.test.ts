import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDbUrl } from "../commands/auth-bootstrap-ceo.js";
import { resolveConnectionString } from "../commands/db-backup.js";

const roots: string[] = [];
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;

function makeInstance(postmaster?: { pid: number; port: number }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-embedded-port-"));
  roots.push(root);
  const dataDir = path.join(root, "db");
  fs.mkdirSync(dataDir);
  if (postmaster) {
    fs.writeFileSync(path.join(dataDir, "postmaster.pid"), `${postmaster.pid}\n${dataDir}\n1764374400\n${postmaster.port}\n`);
  }
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    $meta: { version: 1, updatedAt: "2026-11-29T00:00:00.000Z", source: "configure" },
    database: { mode: "embedded-postgres", embeddedPostgresDataDir: dataDir, embeddedPostgresPort: 54329 },
    logging: { mode: "file" },
    server: {},
  }));
  return configPath;
}

beforeEach(() => {
  delete process.env.DATABASE_URL;
});

afterEach(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.each([
  ["db:backup", (configPath: string) => resolveConnectionString(configPath).value],
  ["auth bootstrap-ceo", (configPath: string) => resolveDbUrl(configPath)],
])("%s embedded postgres port", (_command, resolveUrl) => {
  it.each([
    ["the live postmaster port", { pid: process.pid, port: 49342 }, 49342],
    ["the configured port when the postmaster is not running", { pid: 2147483646, port: 49342 }, 54329],
    ["the configured port when postmaster.pid is missing", undefined, 54329],
  ])("uses %s", (_case, postmaster, expectedPort) => {
    expect(resolveUrl(makeInstance(postmaster))).toBe(`postgres://paperclip:paperclip@127.0.0.1:${expectedPort}/paperclip`);
  });
});

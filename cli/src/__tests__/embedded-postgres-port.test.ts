import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDbUrl } from "../commands/auth-bootstrap-ceo.js";
import { resolveConnectionString } from "../commands/db-backup.js";

const reportedDataDir = vi.hoisted(() => ({ value: null as string | null }));

vi.mock("@paperclipai/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/db/client")>()),
  getPostgresDataDirectory: async () => reportedDataDir.value,
}));

const roots: string[] = [];
const ORIGINAL_ENV = { ...process.env };

type InstanceOptions = {
  postmaster?: { pid: number; port: number };
  relativeDataDir?: boolean;
  otherCluster?: boolean;
};

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-embedded-port-"));
  roots.push(root);
  return root;
}

function writePostmaster(dataDir: string, postmaster: InstanceOptions["postmaster"], otherCluster = false): void {
  fs.mkdirSync(dataDir, { recursive: true });
  reportedDataDir.value = otherCluster ? path.join(os.tmpdir(), "another-cluster") : dataDir;
  if (postmaster) {
    fs.writeFileSync(path.join(dataDir, "postmaster.pid"), `${postmaster.pid}\n${dataDir}\n1764374400\n${postmaster.port}\n`);
  }
}

function makeInstance({ postmaster, relativeDataDir = false, otherCluster = false }: InstanceOptions): string {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, "db"));
  const dataDir = relativeDataDir ? path.join(root, "cwd", "db") : path.join(root, "db");
  if (relativeDataDir) vi.spyOn(process, "cwd").mockReturnValue(path.join(root, "cwd"));
  writePostmaster(dataDir, postmaster, otherCluster);
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    $meta: { version: 1, updatedAt: "2026-11-29T00:00:00.000Z", source: "configure" },
    database: { mode: "embedded-postgres", embeddedPostgresDataDir: relativeDataDir ? "db" : dataDir, embeddedPostgresPort: 54329 },
    logging: { mode: "file" },
    server: {},
  }));
  return configPath;
}

beforeEach(() => {
  delete process.env.DATABASE_URL;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...ORIGINAL_ENV };
  reportedDataDir.value = null;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const live = { pid: process.pid, port: 49342 };

describe.each([
  ["db:backup", async (configPath: string) => (await resolveConnectionString(configPath)).value],
  ["auth bootstrap-ceo", (configPath: string) => resolveDbUrl(configPath)],
])("%s embedded postgres port", (_command, resolveUrl) => {
  it.each([
    ["the live postmaster port", { postmaster: live }, 49342],
    ["the configured port when the postmaster is not running", { postmaster: { pid: 2147483646, port: 49342 } }, 54329],
    ["the configured port when postmaster.pid is missing", {}, 54329],
    ["the live port of a relative data dir resolved like the server", { postmaster: live, relativeDataDir: true }, 49342],
  ])("uses %s", async (_case, options: InstanceOptions, expectedPort) => {
    expect(await resolveUrl(makeInstance(options))).toBe(`postgres://paperclip:paperclip@127.0.0.1:${expectedPort}/paperclip`);
  });

  it("refuses a live port whose database reports another data directory", async () => {
    await expect(resolveUrl(makeInstance({ postmaster: live, otherCluster: true }))).rejects.toThrow("belongs to another instance");
  });
});

it("db:backup uses the live port of the default data dir when config.json is missing", async () => {
  const root = makeRoot();
  process.env.PAPERCLIP_HOME = root;
  process.env.PAPERCLIP_INSTANCE_ID = "default";
  writePostmaster(path.join(root, "instances", "default", "db"), live);

  expect((await resolveConnectionString(path.join(root, "missing-config.json"))).value).toBe(
    "postgres://paperclip:paperclip@127.0.0.1:49342/paperclip",
  );
});

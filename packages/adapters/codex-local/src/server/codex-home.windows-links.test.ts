import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSymlink, seedManagedCodexHome, writeApiKeyAuthJson } from "./codex-home.js";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });

const failure = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });

const subscriptionAuth = (accountId: string, marker: string, lastRefresh: string) =>
  JSON.stringify({
    tokens: {
      id_token: `synthetic-id-token-${marker}`,
      access_token: `synthetic-access-token-${marker}`,
      refresh_token: `synthetic-refresh-token-${marker}`,
      account_id: accountId,
    },
    last_refresh: lastRefresh,
  });

describe("Codex home links when Windows denies symbolic links", () => {
  let root: string;
  let sharedHome: string;
  let managedHome: string;
  let sharedAuth: string;
  let managedAuth: string;

  const seed = (home = managedHome, source = sharedHome) =>
    seedManagedCodexHome(home, { CODEX_HOME: source }, async () => {});

  const isSameFile = async (left: string, right: string) => {
    const [first, second] = await Promise.all([
      fs.lstat(left, { bigint: true }),
      fs.lstat(right, { bigint: true }),
    ]);
    return first.dev === second.dev && first.ino === second.ino;
  };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-links-"));
    sharedHome = path.join(root, "shared");
    managedHome = path.join(root, "managed");
    sharedAuth = path.join(sharedHome, "auth.json");
    managedAuth = path.join(managedHome, "auth.json");
    await fs.mkdir(sharedHome, { recursive: true });
    await fs.writeFile(sharedAuth, subscriptionAuth("acct-host", "first", "2026-07-09T01:00:00Z"), "utf8");
    setPlatform("win32");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", platformDescriptor);
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(["EPERM", "EACCES"])("shares token refreshes in both directions after %s", async (code) => {
    vi.spyOn(fs, "symlink").mockRejectedValue(failure(code));

    await seed();

    const refreshedByHost = subscriptionAuth("acct-host", "second", "2026-07-09T02:00:00Z");
    await fs.writeFile(sharedAuth, refreshedByHost, "utf8");
    expect(await fs.readFile(managedAuth, "utf8")).toBe(refreshedByHost);

    const refreshedByRun = subscriptionAuth("acct-host", "third", "2026-07-09T03:00:00Z");
    await fs.writeFile(managedAuth, refreshedByRun, "utf8");
    expect(await fs.readFile(sharedAuth, "utf8")).toBe(refreshedByRun);
  });

  it("links a nested runtime home through the company home", async () => {
    vi.spyOn(fs, "symlink").mockRejectedValue(failure("EPERM"));
    const runtimeHome = path.join(managedHome, "skill-runtimes", "agent-1", "digest");

    await seed();
    await seed(runtimeHome, managedHome);

    expect(await isSameFile(path.join(runtimeHome, "auth.json"), sharedAuth)).toBe(true);
  });

  it("does not replace a correct link on the next run", async () => {
    vi.spyOn(fs, "symlink").mockRejectedValue(failure("EPERM"));
    await seed();
    const unlink = vi.spyOn(fs, "unlink");
    const remove = vi.spyOn(fs, "rm");
    const logs: string[] = [];

    await seedManagedCodexHome(managedHome, { CODEX_HOME: sharedHome }, async (_stream, text) => {
      logs.push(text);
    });

    expect(unlink).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(logs.join("")).not.toContain("promoted");
    expect(await isSameFile(managedAuth, sharedAuth)).toBe(true);
  });

  it("links again after the host login writes a new file for the same account", async () => {
    vi.spyOn(fs, "symlink").mockRejectedValue(failure("EPERM"));
    await seed();
    await fs.rm(sharedAuth);
    const newLogin = subscriptionAuth("acct-host", "new-login", "2026-07-09T04:00:00Z");
    await fs.writeFile(sharedAuth, newLogin, "utf8");

    await seed();

    expect(await fs.readFile(managedAuth, "utf8")).toBe(newLogin);
    expect(await isSameFile(managedAuth, sharedAuth)).toBe(true);
  });

  it("does not write an API key into the host login", async () => {
    vi.spyOn(fs, "symlink").mockRejectedValue(failure("EPERM"));
    await seed();
    const hostLogin = await fs.readFile(sharedAuth, "utf8");

    await writeApiKeyAuthJson(managedHome, "synthetic-api-key");

    expect(await fs.readFile(sharedAuth, "utf8")).toBe(hostLogin);
    expect(JSON.parse(await fs.readFile(managedAuth, "utf8"))).toEqual({ OPENAI_API_KEY: "synthetic-api-key" });
  });

  it("accepts the link that a concurrent run created first", async () => {
    await fs.mkdir(managedHome, { recursive: true });
    vi.spyOn(fs, "symlink").mockImplementation(async () => {
      await fs.link(sharedAuth, managedAuth);
      throw failure("EPERM");
    });

    await expect(ensureSymlink(managedAuth, sharedAuth)).resolves.toBeUndefined();

    expect(await isSameFile(managedAuth, sharedAuth)).toBe(true);
  });

  it("reports the symbolic link error when a hard link is not possible", async () => {
    const denied = failure("EPERM");
    vi.spyOn(fs, "symlink").mockRejectedValue(denied);
    vi.spyOn(fs, "link").mockRejectedValue(failure("EXDEV"));

    await expect(seed()).rejects.toBe(denied);

    await expect(fs.lstat(managedAuth)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([["linux", "EPERM"], ["darwin", "EACCES"], ["win32", "ENOSPC"]] as const)(
    "does not use a hard link on %s after %s",
    async (platform, code) => {
      setPlatform(platform);
      const error = failure(code);
      vi.spyOn(fs, "symlink").mockRejectedValue(error);
      const link = vi.spyOn(fs, "link");

      await expect(seed()).rejects.toBe(error);

      expect(link).not.toHaveBeenCalled();
    },
  );
});
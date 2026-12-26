import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GROK_SYNC_ALLOWLIST,
  grokHomeHasSession,
  grokHomeHasUsableAuth,
  isGrokUuidIdentityKey,
  isSameGrokAuthAccount,
  parseGrokAuthPayload,
  resolveGrokAuthOrigin,
  stageGrokHomeForSync,
  verifyGrokAuthPayload,
} from "./grok-home.js";

describe("GROK_SYNC_ALLOWLIST", () => {
  it("holds exactly one name: auth.json", () => {
    expect(GROK_SYNC_ALLOWLIST).toEqual(["auth.json"]);
  });
});

describe("stageGrokHomeForSync", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeRoot(prefix: string): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(root);
    return root;
  }

  it("starts fresh instead of throwing when private history exceeds the lookup bound", async () => {
    const root = await makeRoot("paperclip-grok-large-history-");
    const sessions = path.join(root, "sessions");
    await fs.mkdir(sessions);
    for (let offset = 0; offset < 5001; offset += 100) {
      await Promise.all(Array.from({ length: Math.min(100, 5001 - offset) }, (_, index) => fs.writeFile(path.join(sessions, `other-${offset + index}.json`), "{}")));
    }
    await expect(grokHomeHasSession(root, "requested-session")).resolves.toBe(false);
  });

  it("stages auth.json and stages no other file", async () => {
    const root = await makeRoot("paperclip-grok-stage-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ ok: true }), "utf8");
    // A decoy runtime file the allowlist must not pick up.
    await fs.writeFile(path.join(home, "sessions.sqlite"), "decoy", "utf8");

    const staged = await stageGrokHomeForSync(home, { runId: "run-1" });
    cleanupDirs.push(staged);

    expect(await fs.readdir(staged)).toEqual(["auth.json"]);
    expect(await fs.readFile(path.join(staged, "auth.json"), "utf8")).toBe(
      JSON.stringify({ ok: true }),
    );
  });

  it("creates the staged directory with mode 0700", async () => {
    const root = await makeRoot("paperclip-grok-stage-dir-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, "auth.json"), "{}", "utf8");

    const staged = await stageGrokHomeForSync(home, { runId: "run-dir" });
    cleanupDirs.push(staged);

    const mode = (await fs.stat(staged)).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it("writes the staged auth.json with mode 0600", async () => {
    const root = await makeRoot("paperclip-grok-stage-mode-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    // Source file at a world-readable mode; the staged copy must still land 0600.
    await fs.writeFile(path.join(home, "auth.json"), "{}", { mode: 0o644 });

    const staged = await stageGrokHomeForSync(home, { runId: "run-mode" });
    cleanupDirs.push(staged);

    const mode = (await fs.stat(path.join(staged, "auth.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("dereferences an auth.json symlink to bytes", async () => {
    const root = await makeRoot("paperclip-grok-stage-symlink-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    const authSource = path.join(root, "shared-auth.json");
    await fs.writeFile(authSource, JSON.stringify({ live: "token" }), "utf8");
    await fs.symlink(authSource, path.join(home, "auth.json"));

    const staged = await stageGrokHomeForSync(home, { runId: "run-symlink" });
    cleanupDirs.push(staged);

    const stagedAuthPath = path.join(staged, "auth.json");
    expect(await fs.readFile(stagedAuthPath, "utf8")).toBe(JSON.stringify({ live: "token" }));
    // The staged copy is a real file, not a symlink into the shared source.
    expect((await fs.lstat(stagedAuthPath)).isSymbolicLink()).toBe(false);
  });

  it("treats an absent auth.json as absent", async () => {
    const root = await makeRoot("paperclip-grok-stage-absent-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });

    const staged = await stageGrokHomeForSync(home, { runId: "run-absent" });
    cleanupDirs.push(staged);

    expect(await fs.readdir(staged)).toEqual([]);
  });

  it("treats a dangling auth.json symlink as absent", async () => {
    const root = await makeRoot("paperclip-grok-stage-dangling-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    await fs.symlink(path.join(root, "gone", "auth.json"), path.join(home, "auth.json"));

    const staged = await stageGrokHomeForSync(home, { runId: "run-dangling" });
    cleanupDirs.push(staged);

    expect(await fs.readdir(staged)).toEqual([]);
  });

  it("removes the staged directory on an unexpected error", async () => {
    const root = await makeRoot("paperclip-grok-stage-fail-");
    const home = path.join(root, "grok-home");
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, "auth.json"), "{}", "utf8");

    let createdDir: string | null = null;
    const realMkdtemp = fs.mkdtemp.bind(fs);
    vi.spyOn(fs, "mkdtemp").mockImplementation(async (prefix: string, ...rest: unknown[]) => {
      const dir = await (realMkdtemp as typeof fs.mkdtemp)(prefix, ...(rest as []));
      createdDir = dir as string;
      return dir;
    });
    vi.spyOn(fs, "readFile").mockRejectedValue(
      Object.assign(new Error("boom"), { code: "EACCES" }),
    );

    await expect(stageGrokHomeForSync(home, { runId: "run-fail" })).rejects.toThrow("boom");
    expect(createdDir).not.toBeNull();
    await expect(fs.access(createdDir as unknown as string)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("Grok auth payload parsing and origin resolution", () => {
  const legacyKey = "https://auth.x.ai::11111111-1111-4111-8111-111111111111";

  it("accepts legacy UUID keys and unified cursor::<id> keys", () => {
    for (const identityKey of [
      legacyKey,
      "cursor::session",
      "cursor::user_42",
      "cursor::11111111-1111-4111-8111-111111111111",
    ]) {
      const parsed = parseGrokAuthPayload({
        [identityKey]: { key: "access-1", refresh_token: "refresh-1" },
      });
      expect(parsed?.identityKey).toBe(identityKey);
    }
    expect(isGrokUuidIdentityKey(legacyKey)).toBe(true);
    expect(isGrokUuidIdentityKey("cursor::session")).toBe(false);
  });

  it("rejects malformed, empty, and multi-key payloads", () => {
    for (const raw of [
      {},
      { "issuer::not-a-uuid": { key: "k", refresh_token: "r" } },
      { "cursor::": { key: "k", refresh_token: "r" } },
      { "cursor::bad/id": { key: "k", refresh_token: "r" } },
      { "cursor::bad id": { key: "k", refresh_token: "r" } },
      { "CURSOR::session": { key: "k", refresh_token: "r" } },
      { some_fixed_key: { key: "k", refresh_token: "r" } },
      {
        "cursor::session": { key: "k1", refresh_token: "r1" },
        [legacyKey]: { key: "k2", refresh_token: "r2" },
      },
    ]) {
      expect(parseGrokAuthPayload(raw)).toBeNull();
    }
  });

  it("requires matching refresh_token for non-UUID cursor::session account equivalence", () => {
    const legacyA = parseGrokAuthPayload({ [legacyKey]: { key: "k1", refresh_token: "r1" } })!;
    const legacyB = parseGrokAuthPayload({ [legacyKey]: { key: "k2", refresh_token: "r2" } })!;
    expect(isSameGrokAuthAccount(legacyA, legacyB)).toBe(true);

    const cursorA1 = parseGrokAuthPayload({ "cursor::session": { key: "k1", refresh_token: "rt-same" } })!;
    const cursorA2 = parseGrokAuthPayload({ "cursor::session": { key: "k2", refresh_token: "rt-same" } })!;
    const cursorB = parseGrokAuthPayload({ "cursor::session": { key: "k3", refresh_token: "rt-other" } })!;
    expect(isSameGrokAuthAccount(cursorA1, cursorA2)).toBe(true);
    expect(isSameGrokAuthAccount(cursorA1, cursorB)).toBe(false);
  });

  it("resolves allowlisted origins and fails closed on untrusted origins or issuers", () => {
    expect(
      resolveGrokAuthOrigin(
        parseGrokAuthPayload({ [legacyKey]: { key: "k", refresh_token: "r" } })!,
      ),
    ).toEqual({ kind: "xai", apiOrigin: "https://api.x.ai" });

    expect(
      resolveGrokAuthOrigin(
        parseGrokAuthPayload({
          [legacyKey]: { key: "k", refresh_token: "r", api_origin: "https://api.x.ai" },
        })!,
      ),
    ).toEqual({ kind: "xai", apiOrigin: "https://api.x.ai" });

    expect(
      resolveGrokAuthOrigin(
        parseGrokAuthPayload({
          "cursor::session": {
            key: "k",
            refresh_token: "r",
            auth_mode: "oidc",
            oidc_issuer: "https://cursor.com",
            api_origin: "https://api2.cursor.sh",
          },
        })!,
      ),
    ).toEqual({ kind: "cursor", apiOrigin: "https://api2.cursor.sh" });

    expect(
      resolveGrokAuthOrigin(
        parseGrokAuthPayload({
          "cursor::session": {
            key: "k",
            refresh_token: "r",
            oidc_issuer: "https://cursor.com",
          },
        })!,
      ),
    ).toEqual({ kind: "cursor", apiOrigin: "https://api2.cursor.sh" });

    expect(
      resolveGrokAuthOrigin(
        parseGrokAuthPayload({
          "cursor::session": {
            key: "k",
            refresh_token: "r",
            api_origin: "https://api2direct.cursor.sh",
          },
        })!,
      ),
    ).toEqual({ kind: "cursor", apiOrigin: "https://api2direct.cursor.sh" });

    for (const untrusted of [
      { [legacyKey]: { key: "k", refresh_token: "r", api_origin: "https://evil.example" } },
      { [legacyKey]: { key: "k", refresh_token: "r", api_origin: "http://api.x.ai" } },
      { [legacyKey]: { key: "k", refresh_token: "r", api_origin: "https://api.x.ai/v2" } },
      { "cursor::session": { key: "k", refresh_token: "r", api_origin: "https://evil.example" } },
      { "cursor::session": { key: "k", refresh_token: "r", api_origin: "https://api.x.ai" } },
      { "cursor::session": { key: "k", refresh_token: "r", api_origin: "http://api2.cursor.sh" } },
      { "cursor::session": { key: "k", refresh_token: "r", api_origin: "https://api2.cursor.sh/evil" } },
      { "cursor::session": { key: "k", refresh_token: "r", oidc_issuer: "https://evil.example" } },
      { "cursor::session": { key: "k", refresh_token: "r", oidc_issuer: 123 } },
    ]) {
      expect(resolveGrokAuthOrigin(parseGrokAuthPayload(untrusted)!)).toBeNull();
    }
  });

  it("recognizes cursor::session auth.json in grokHomeHasUsableAuth", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-grok-cursor-home-"));
    try {
      await fs.writeFile(
        path.join(home, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: "cursor-access",
            refresh_token: "cursor-refresh",
            auth_mode: "oidc",
            oidc_issuer: "https://cursor.com",
            api_origin: "https://api2.cursor.sh",
          },
        }),
        { mode: 0o600 },
      );
      await expect(grokHomeHasUsableAuth(home)).resolves.toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe("verifyGrokAuthPayload", () => {
  const legacyKey = "https://auth.x.ai::11111111-1111-4111-8111-111111111111";

  it("verifies legacy xAI credentials against /v1/models", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const response = { ok: true, body: { cancel } } as unknown as Response;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const payload = parseGrokAuthPayload({
      [legacyKey]: { key: "xai-key-1", refresh_token: "xai-refresh-1" },
    })!;

    await expect(verifyGrokAuthPayload(payload, fetchImpl)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.x.ai/v1/models",
      expect.objectContaining({
        headers: { Authorization: "Bearer xai-key-1" },
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("verifies Cursor OIDC credentials against GetMe on allowlisted and default origins", async () => {
    for (const [apiOrigin, expectedOrigin] of [
      ["https://api2.cursor.sh", "https://api2.cursor.sh"],
      ["https://api2direct.cursor.sh", "https://api2direct.cursor.sh"],
      [undefined, "https://api2.cursor.sh"],
    ] as const) {
      const cancel = vi.fn().mockResolvedValue(undefined);
      const response = { ok: true, body: { cancel } } as unknown as Response;
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      const value: Record<string, unknown> = {
        key: "cursor-key-1",
        refresh_token: "cursor-refresh-1",
        auth_mode: "oidc",
        oidc_issuer: "https://cursor.com",
      };
      if (apiOrigin !== undefined) value.api_origin = apiOrigin;
      const payload = parseGrokAuthPayload({ "cursor::session": value })!;

      await expect(verifyGrokAuthPayload(payload, fetchImpl)).resolves.toBe(true);
      expect(fetchImpl).toHaveBeenCalledWith(
        `${expectedOrigin}/aiserver.v1.DashboardService/GetMe`,
        expect.objectContaining({
          method: "POST",
          headers: {
            Authorization: "Bearer cursor-key-1",
            "Content-Type": "application/json",
          },
          body: "{}",
          redirect: "error",
          signal: expect.any(AbortSignal),
        }),
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it("returns false on non-2xx responses and fetch errors", async () => {
    const payload = parseGrokAuthPayload({
      "cursor::session": {
        key: "cursor-key-2",
        refresh_token: "cursor-refresh-2",
        oidc_issuer: "https://cursor.com",
      },
    })!;

    const cancel = vi.fn().mockResolvedValue(undefined);
    const failedResponse = { ok: false, body: { cancel } } as unknown as Response;
    const fetch401 = vi.fn<typeof fetch>().mockResolvedValue(failedResponse);
    await expect(verifyGrokAuthPayload(payload, fetch401)).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);

    const fetchRejected = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("redirect error"));
    await expect(verifyGrokAuthPayload(payload, fetchRejected)).resolves.toBe(false);
  });

  it("returns false without issuing HTTP requests for unusable or untrusted payloads", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const raw of [
      { "cursor::session": { key: "", refresh_token: "r", oidc_issuer: "https://cursor.com" } },
      { "cursor::session": { key: "k", refresh_token: "", oidc_issuer: "https://cursor.com" } },
      { "cursor::session": { key: "k", refresh_token: "r", oidc_issuer: "https://cursor.com", api_origin: "https://evil.example" } },
      { "cursor::session": { key: "k", refresh_token: "r", oidc_issuer: "https://evil.example", api_origin: "https://api2.cursor.sh" } },
      { [legacyKey]: { key: "k", refresh_token: "r", api_origin: "https://evil.example" } },
    ]) {
      const payload = parseGrokAuthPayload(raw)!;
      await expect(verifyGrokAuthPayload(payload, fetchImpl)).resolves.toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

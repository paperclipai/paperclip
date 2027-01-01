import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HttpError } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { createTailscaleNetworkManager, parseTailscaleMtu, tailscaleNetworks } from "./network.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe("Tailscale environment network process boundary", () => {
  let dir: string;
  let manager: ReturnType<typeof createTailscaleNetworkManager>;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-tailnet-test-"));
    const daemon = path.join(dir, "tailscaled");
    const cli = path.join(dir, "tailscale");
    await fs.writeFile(daemon, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const socket = process.argv.find(arg => arg.startsWith('--socket=')).slice('--socket='.length);
fs.writeFileSync(path.join(path.dirname(socket), 'pid'), String(process.pid), { mode: 0o600 });
fs.writeFileSync(path.join(path.dirname(socket), 'mtu'), process.env.TS_DEBUG_MTU ?? '', { mode: 0o600 });
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    await fs.writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = path.dirname(args[0].slice('--socket='.length));
const state = path.join(dir, 'state');
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls"))}, JSON.stringify(args) + '\\n');
if (!fs.existsSync(path.join(dir, 'pid'))) process.exit(4);
if (args[1] === 'up') {
  if (fs.existsSync(state) && fs.readFileSync(state, 'utf8').includes('expired-fixture-state')) process.exit(1);
  const key = args.find(a => a.startsWith('--auth-key=file:'));
  if (key) {
    const file = key.slice('--auth-key=file:'.length);
    if ((fs.statSync(file).mode & 0o777) !== 0o600) process.exit(2);
    if (!fs.readFileSync(file, 'utf8').startsWith('tskey-auth-')) process.exit(3);
    fs.writeFileSync(state, JSON.stringify({ MachineKey: 'fixture-node-state' }), { mode: 0o600 });
  }
} else if (args[1] === 'status') {
  console.log(JSON.stringify({ BackendState: fs.existsSync(state) ? 'Running' : 'NeedsLogin' }));
}
`, { mode: 0o700 });
    manager = createTailscaleNetworkManager({ daemon, cli });
  });
  afterEach(async () => { await manager.close(); vi.unstubAllEnvs(); await fs.rm(dir, { recursive: true, force: true }); });

  it("uses executable settings loaded after the shared manager was imported", async () => {
    vi.stubEnv("PAPERCLIP_TAILSCALE_CLI", path.join(dir, "tailscale"));
    vi.stubEnv("PAPERCLIP_TAILSCALED", path.join(dir, "tailscaled"));
    manager = tailscaleNetworks;
    const socket = await manager.connect({ identity: "late-config", credential: "tskey-auth-fixture", persist: async () => {} });
    expect((await fs.stat(path.dirname(socket))).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(dir, "calls"), "utf8")).toContain('"up"');
  });

  it("uses a private key file, coalesces connections, and saves node state before use", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const input = { identity: "company:connection", credential: "tskey-auth-fixture", persist };
    const [socket, sameSocket] = await Promise.all([manager.connect(input), manager.connect(input)]);
    expect(socket).toBe(sameSocket);
    expect((await fs.stat(path.dirname(socket))).mode & 0o777).toBe(0o700);
    expect(persist).toHaveBeenCalledOnce();
    const state = persist.mock.calls[0][0] as string;
    expect(state).toMatch(/^paperclip-tailscale-state-v1:/);
    expect(Buffer.from(state.split(":")[1], "base64").toString()).toContain("fixture-node-state");
    expect(await manager.connect({ ...input, credential: state })).toBe(socket);
    const calls = await fs.readFile(path.join(dir, "calls"), "utf8");
    expect(calls).not.toContain(input.credential);
    expect(calls).toContain("--auth-key=file:");
    await expect(fs.stat(path.join(path.dirname(socket), "key"))).rejects.toThrow();
    await manager.close();
    await expect(fs.stat(path.dirname(socket))).rejects.toThrow();
  });

  it("restores an identity after a process restart without using the single-use key again", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    await manager.connect({ identity: "same-connection", credential: "tskey-auth-fixture", persist });
    const credential = persist.mock.calls[0][0] as string;
    await manager.close();
    await fs.writeFile(path.join(dir, "calls"), "");
    await manager.connect({ identity: "same-connection", credential, persist });
    expect(await fs.readFile(path.join(dir, "calls"), "utf8")).not.toContain("--auth-key");
  });

  it("retires a daemon without waiting for a shutdown state write blocked by secret deletion", async () => {
    const entered = deferred(), release = deferred(), finished = deferred();
    let persisting = false;
    const persist = vi.fn(async () => {
      if (persist.mock.calls.length === 2) { persisting = true; entered.resolve(); await release.promise; finished.resolve(); }
    });
    const identity = "retired-connection";
    const socket = await manager.connect({ identity, credential: "tskey-auth-fixture", persist });
    const remoteDir = path.dirname(socket);
    const pid = Number(await fs.readFile(path.join(remoteDir, "pid"), "utf8"));
    await fs.writeFile(path.join(remoteDir, "state"), JSON.stringify({ MachineKey: "fixture-updated-state" }));
    const closing = manager.disconnect(identity);
    try {
      await Promise.race([entered.promise, closing.then(() => { throw new Error("Shutdown did not enter persistence"); })]);
      await manager.disconnect(identity, { discardState: true });
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      await expect(fs.stat(remoteDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { release.resolve(); if (persisting) await finished.promise; await closing; }
  });

  it("fails closed if state cannot be stored, cleans up, and allows retry", async () => {
    const persist = vi.fn().mockRejectedValueOnce(new Error("vault unavailable")).mockResolvedValue(undefined);
    const input = { identity: "retry", credential: "tskey-auth-fixture", persist };
    await expect(manager.connect(input)).rejects.toThrow("Tailscale could not connect");
    const calls = (await fs.readFile(path.join(dir, "calls"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    await expect(fs.stat(path.dirname(calls[0][0].slice("--socket=".length)))).rejects.toThrow();
    await expect(manager.connect(input)).resolves.toContain("/paperclip-ts-");
  });

  it("does not mix identities and never exposes a failed credential", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const one = await manager.connect({ identity: "company-one", credential: "tskey-auth-fixture", persist });
    const two = await manager.connect({ identity: "company-two", credential: "tskey-auth-fixture", persist });
    expect(one).not.toBe(two);
    await expect(manager.connect({ identity: "invalid", credential: "sensitive-invalid-key", persist })).rejects.toThrow("Tailscale could not connect");
    await expect(manager.connect({ identity: "invalid", credential: "tskey-auth-fixed", persist })).resolves.toContain("/paperclip-ts-");
  });

  it("reports a tailnet that rejects a new key as reauthorization, not a server fault", async () => {
    const logWarn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      const failure = await manager.connect({ identity: "rejected-key", credential: "sensitive-invalid-key", persist: async () => undefined })
        .then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(HttpError);
      expect(failure).toMatchObject({ status: 422, message: "Tailscale could not connect. Reconnect Tailscale and check its access policy.",
        details: { code: "tailscale_reauthorization_required" } });
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain("sensitive-invalid-key");
      expect(logWarn).toHaveBeenCalledWith({ exitCode: 3 }, "Tailscale rejected the network sign-in");
    } finally { logWarn.mockRestore(); }
  });

  it("reports a tailnet that rejects a saved node identity as reauthorization", async () => {
    const expired = "paperclip-tailscale-state-v1:" + Buffer.from(JSON.stringify({ MachineKey: "expired-fixture-state" })).toString("base64");
    const logWarn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      await expect(manager.connect({ identity: "expired-node", credential: expired, persist: async () => undefined }))
        .rejects.toMatchObject({ status: 422, details: { code: "tailscale_reauthorization_required" } });
    } finally { logWarn.mockRestore(); }
  });

  it("keeps daemon and state-storage failures as reportable server faults", async () => {
    const missing = createTailscaleNetworkManager({ daemon: path.join(dir, "missing") });
    try {
      const startup = await missing.connect({ identity: "missing-daemon", credential: "tskey-auth-fixture", persist: async () => undefined })
        .then(() => null, (error: unknown) => error);
      expect(startup).toBeInstanceOf(Error);
      expect(startup).not.toBeInstanceOf(HttpError);
    } finally { await missing.close(); }
    const storage = await manager.connect({ identity: "vault-down", credential: "tskey-auth-fixture",
      persist: async () => { throw new Error("vault unavailable"); } }).then(() => null, (error: unknown) => error);
    expect(storage).toBeInstanceOf(Error);
    expect(storage).not.toBeInstanceOf(HttpError);
  });

  it.each([false, true])("keeps the current daemon when an older credential read resumes (replacement during reload=%s)", async replaceDuringReload => {
    const state = (name: string) => "paperclip-tailscale-state-v1:" + Buffer.from(JSON.stringify({ MachineKey: name })).toString("base64");
    const oldCredential = state("old-fixture-state");
    let credential = state("current-fixture-state");
    const persist = vi.fn().mockResolvedValue(undefined);
    const input = { identity: "stale-read", credential, persist };
    let currentSocket = await manager.connect(input);
    const currentPid = Number(await fs.readFile(path.join(path.dirname(currentSocket), "pid"), "utf8"));
    const loading = deferred();
    const release = deferred();
    const snapshot = credential;
    const reload = vi.fn(async () => {
      if (reload.mock.calls.length === 1) { loading.resolve(); await release.promise; return snapshot; }
      return credential;
    });
    const connecting = manager.connect({ ...input, credential: oldCredential, reload });
    const settled = connecting.catch(() => undefined);
    try {
      await loading.promise;
      expect(() => process.kill(currentPid, 0)).not.toThrow();
      await expect(fs.stat(path.dirname(currentSocket))).resolves.toBeDefined();
      if (replaceDuringReload) {
        credential = state("newer-fixture-state");
        currentSocket = await manager.connect({ ...input, credential });
      }
      const latestPid = Number(await fs.readFile(path.join(path.dirname(currentSocket), "pid"), "utf8"));
      release.resolve();
      expect(await connecting).toBe(currentSocket);
      expect(reload).toHaveBeenCalledTimes(replaceDuringReload ? 2 : 1);
      expect(() => process.kill(latestPid, 0)).not.toThrow();
      await expect(fs.stat(path.dirname(currentSocket))).resolves.toBeDefined();
      const calls = (await fs.readFile(path.join(dir, "calls"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(calls.filter(args => args[1] === "up")).toHaveLength(replaceDuringReload ? 2 : 1);
    } finally {
      release.resolve();
      await settled;
    }
  });

  it("does not let a ready-daemon reload cross manager shutdown", async () => {
    const state = (name: string) => "paperclip-tailscale-state-v1:" + Buffer.from(JSON.stringify({ MachineKey: name })).toString("base64");
    const input = { identity: "reload-shutdown", credential: state("current-fixture-state"), persist: async () => undefined };
    await manager.connect(input);
    const loading = deferred();
    const release = deferred();
    const connecting = manager.connect({ ...input, credential: state("stale-fixture-state"),
      reload: async () => { loading.resolve(); await release.promise; return input.credential; } });
    const assertion = expect(connecting).rejects.toThrow("Tailscale");
    try {
      await loading.promise;
      await manager.close();
      const socket = await manager.connect({ ...input, credential: state("new-generation-fixture-state") });
      const pid = Number(await fs.readFile(path.join(path.dirname(socket), "pid"), "utf8"));
      release.resolve();
      await assertion;
      expect(() => process.kill(pid, 0)).not.toThrow();
      await expect(fs.stat(path.dirname(socket))).resolves.toBeDefined();
      const calls = (await fs.readFile(path.join(dir, "calls"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(calls.filter(args => args[1] === "up")).toHaveLength(2);
    } finally {
      release.resolve();
      await connecting.catch(() => undefined);
    }
  });

  it("handles a missing daemon without leaving a pending connection", async () => {
    const missing = createTailscaleNetworkManager({ daemon: path.join(dir, "missing") });
    await expect(missing.connect({ identity: "missing", credential: "tskey-auth-fixture", persist: async () => undefined })).rejects.toThrow("Tailscale could not connect");
    await missing.close();
  });

  it("cancels startup before the daemon is launched", async () => {
    const connecting = manager.connect({ identity: "cancel", credential: "tskey-auth-fixture", persist: async () => undefined });
    const assertion = expect(connecting).rejects.toThrow("Tailscale could not connect");
    await manager.close();
    await assertion;
    await expect(fs.stat(path.join(dir, "calls"))).rejects.toThrow();
  });

  it("waits for a stopped daemon's state write before reconnecting with current credentials", async () => {
    const saving = deferred();
    const release = deferred();
    let credential = "tskey-auth-fixture";
    let writes = 0;
    const persist = vi.fn(async (value: string) => {
      writes += 1;
      if (writes === 2) {
        saving.resolve();
        await release.promise;
      }
      credential = value;
    });
    const reload = vi.fn(async () => credential);
    const input = { identity: "closing", credential, persist, reload };
    const socket = await manager.connect(input);
    const staleCredential = credential;
    await fs.writeFile(path.join(path.dirname(socket), "state"), JSON.stringify({ MachineKey: "rotated-fixture-state" }));
    const pid = Number(await fs.readFile(path.join(path.dirname(socket), "pid"), "utf8"));
    process.kill(pid, "SIGTERM");
    await saving.promise;

    let settled = false;
    const reconnect = manager.connect({ ...input, credential: staleCredential }).then(value => { settled = true; return value; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally { release.resolve(); }
    const nextSocket = await reconnect;
    expect(nextSocket).not.toBe(socket);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(path.join(path.dirname(nextSocket), "state"), "utf8"))).toEqual({ MachineKey: "rotated-fixture-state" });
    await expect(fs.stat(path.dirname(socket))).rejects.toThrow();
  });

  it("coalesces callers whose credential was refreshed while startup was pending", async () => {
    const loading = deferred();
    const release = deferred();
    const credential = "paperclip-tailscale-state-v1:" + Buffer.from(JSON.stringify({ MachineKey: "current-fixture-state" })).toString("base64");
    const reload = vi.fn(async () => { loading.resolve(); await release.promise; return credential; });
    const input = { identity: "refresh-startup", credential: "tskey-auth-fixture", reload, persist: async () => undefined };
    const first = manager.connect(input);
    await loading.promise;
    const second = manager.connect({ ...input, credential });
    const pair = Promise.all([first, second]);
    release.resolve();
    const [one, two] = await pair;
    expect(one).toBe(two);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(["disconnect", "close"] as const)("%s cancels startup while the credential provider is still loading", async operation => {
    const loading = deferred();
    const release = deferred();
    const connecting = manager.connect({ identity: "cancel-load", credential: "tskey-auth-fixture", persist: async () => undefined,
      reload: async () => { loading.resolve(); await release.promise; return "tskey-auth-fixture"; } });
    const assertion = expect(connecting).rejects.toThrow("Tailscale could not connect");
    await loading.promise;
    if (operation === "disconnect") await manager.disconnect("cancel-load");
    else await manager.close();
    release.resolve();
    await assertion;
    await expect(fs.stat(path.join(dir, "calls"))).rejects.toThrow();
  });

  it("does not restart a queued reconnect after manager shutdown", async () => {
    const saving = deferred();
    const release = deferred();
    let writes = 0;
    const persist = vi.fn(async () => { writes += 1; if (writes === 2) { saving.resolve(); await release.promise; } });
    const input = { identity: "stop-reconnect", credential: "tskey-auth-fixture", persist };
    const socket = await manager.connect(input);
    await fs.writeFile(path.join(path.dirname(socket), "state"), JSON.stringify({ MachineKey: "changed-fixture-state" }));
    process.kill(Number(await fs.readFile(path.join(path.dirname(socket), "pid"), "utf8")), "SIGTERM");
    await saving.promise;
    const assertion = expect(manager.connect(input)).rejects.toThrow("Tailscale stopped");
    const stopping = manager.close();
    release.resolve();
    await stopping;
    await assertion;
    const calls = (await fs.readFile(path.join(dir, "calls"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(calls.filter(args => args[1] === "up")).toHaveLength(1);
  });

  it("forwards validated PAPERCLIP_TAILSCALE_MTU to tailscaled as TS_DEBUG_MTU", async () => {
    vi.stubEnv("PAPERCLIP_TAILSCALE_MTU", "1200");
    const socket = await manager.connect({ identity: "mtu-configured", credential: "tskey-auth-fixture", persist: async () => undefined });
    expect(await fs.readFile(path.join(path.dirname(socket), "mtu"), "utf8")).toBe("1200");
  });

  it("leaves TS_DEBUG_MTU unset or inherited when PAPERCLIP_TAILSCALE_MTU is unset", async () => {
    vi.stubEnv("PAPERCLIP_TAILSCALE_MTU", "");
    vi.stubEnv("TS_DEBUG_MTU", "");
    const unsetSocket = await manager.connect({ identity: "mtu-unset", credential: "tskey-auth-fixture", persist: async () => undefined });
    expect(await fs.readFile(path.join(path.dirname(unsetSocket), "mtu"), "utf8")).toBe("");

    vi.stubEnv("TS_DEBUG_MTU", "1240");
    const inheritedSocket = await manager.connect({ identity: "mtu-inherited", credential: "tskey-auth-fixture", persist: async () => undefined });
    expect(await fs.readFile(path.join(path.dirname(inheritedSocket), "mtu"), "utf8")).toBe("1240");
  });

  it("fails closed and logs a safe operator error when PAPERCLIP_TAILSCALE_MTU is invalid", async () => {
    expect(parseTailscaleMtu(undefined)).toBeUndefined();
    expect(parseTailscaleMtu("  ")).toBeUndefined();
    expect(parseTailscaleMtu("576")).toBe(576);
    expect(parseTailscaleMtu("1200")).toBe(1200);
    expect(parseTailscaleMtu("1500")).toBe(1500);
    for (const invalid of ["0", "575", "1501", "1200.5", "-1200", "abc", "1200px"]) {
      expect(() => parseTailscaleMtu(invalid)).toThrow("Invalid PAPERCLIP_TAILSCALE_MTU; expected an integer between 576 and 1500");
    }
    const logError = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      vi.stubEnv("PAPERCLIP_TAILSCALE_MTU", "invalid");
      await expect(manager.connect({ identity: "mtu-invalid", credential: "tskey-auth-fixture", persist: async () => undefined }))
        .rejects.toThrow("Tailscale could not connect");
      expect(logError).toHaveBeenCalledWith(
        { envVar: "PAPERCLIP_TAILSCALE_MTU", min: 576, max: 1500 },
        "Invalid PAPERCLIP_TAILSCALE_MTU; expected an integer between 576 and 1500",
      );
      await expect(fs.stat(path.join(dir, "calls"))).rejects.toThrow();
    } finally {
      logError.mockRestore();
    }
  });
});

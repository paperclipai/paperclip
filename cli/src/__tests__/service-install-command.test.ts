import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerServiceCommands } from "../commands/service.js";
import { ensureServiceShim } from "../onboard-service.js";
import { detectServiceManager, type ServiceManager } from "../services/service-manager.js";

vi.mock("../onboard-service.js", () => ({ ensureServiceShim: vi.fn() }));
vi.mock("../services/service-manager.js", () => ({ detectServiceManager: vi.fn() }));

const install = vi.fn(async () => ({ changed: true }));

function runInstall(...args: string[]) {
  const program = new Command();
  registerServiceCommands(program);
  return program.parseAsync(["service", "install", ...args], { from: "user" });
}

describe("service install command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(ensureServiceShim).mockResolvedValue({ ok: true, installedNow: false });
    vi.mocked(detectServiceManager).mockResolvedValue({
      supported: true,
      manager: {
        platform: "systemd",
        serviceName: "paperclipai.service",
        definitionPath: "/service/paperclipai.service",
        install,
      } as unknown as ServiceManager,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("checks the shim before installing and preserves JSON output and start flags", async () => {
    await runInstall("--json", "--no-start-now", "--no-start-on-login");

    expect(ensureServiceShim).toHaveBeenCalledWith({ installIfMissing: false });
    expect(vi.mocked(ensureServiceShim).mock.invocationCallOrder[0]).toBeLessThan(install.mock.invocationCallOrder[0]!);
    expect(install).toHaveBeenCalledWith({ startNow: false, startOnLogin: false });
    expect(console.log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      installed: true,
      changed: true,
      platform: "systemd",
      serviceName: "paperclipai.service",
      definitionPath: "/service/paperclipai.service",
      lingerEnabled: false,
    }, null, 2));
  });

  it("rejects a missing shim without installing or printing success JSON", async () => {
    vi.mocked(ensureServiceShim).mockResolvedValue({ ok: false, installedNow: false, reason: "missing shim" });

    await expect(runInstall("--json")).rejects.toThrow(
      "Background service not installed: missing shim. Run `paperclipai install`, then `paperclipai service install`.",
    );
    expect(install).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it("allows creating the managed shim without --json", async () => {
    await runInstall();

    expect(ensureServiceShim).toHaveBeenCalledWith({ installIfMissing: true });
    expect(install).toHaveBeenCalledWith({ startNow: true, startOnLogin: true });
  });
});

describe("service status command", () => {
  let home: string;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    home = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-service-status-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_CONFIG", path.join(home, "missing-config.json"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.mocked(detectServiceManager).mockResolvedValue({
      supported: true,
      manager: { status: vi.fn(async () => ({ installed: true, active: true })) } as unknown as ServiceManager,
    });
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const unexpected = (status: number, contentType: string) =>
    `Unexpected health response from http://127.0.0.1:3100/api/health (HTTP ${status}, content-type ${contentType})`;

  it.each([
    ["a plain-text reply", 200, "text/plain", "Client sent an HTTP request to an HTTPS server.", null, unexpected(200, "text/plain")],
    ["malformed JSON", 200, "application/json", "{\"status\":", null, unexpected(200, "application/json")],
    ["the server's unhealthy reply", 503, "application/json", JSON.stringify({ status: "unhealthy", serverVersion: "1.2.3", error: "database_unreachable" }), "1.2.3", "Health check at http://127.0.0.1:3100/api/health returned HTTP 503: database_unreachable"],
    ["a starting server", 200, "application/json", JSON.stringify({ status: "starting", serverVersion: "1.2.3" }), "1.2.3", "Health check at http://127.0.0.1:3100/api/health returned HTTP 200: starting"],
    ["a non-2xx reply without a reason", 502, "application/json", "{}", null, unexpected(502, "application/json")],
    ["a failed body read", 200, "application/json", new ReadableStream({ start: (controller) => controller.error(new Error("socket hang up")) }), null, "socket hang up"],
  ])("reports %s as a clear health error", async (_label, status, contentType, body, serverVersion, error) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status, headers: { "content-type": contentType } })));
    const program = new Command();
    registerServiceCommands(program);

    await program.parseAsync(["service", "status", "--json"], { from: "user" });

    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string).health).toEqual({ ok: false, serverVersion, error });
  });
});

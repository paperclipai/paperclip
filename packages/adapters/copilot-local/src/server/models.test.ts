import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as fallbackModels } from "../index.js";
import {
  createModelsCache,
  discoverCopilotModels,
  parseCopilotAcpModels,
  toCopilotAdapterModels,
  type ModelsCache,
} from "./models.js";

const acpModel = (modelId: string, name?: string, enablement?: string) => ({
  modelId,
  ...(name === undefined ? {} : { name }),
  _meta: enablement === undefined ? {} : { copilotEnablement: enablement },
});

const frame = (value: unknown) => JSON.stringify(value);

const sessionNewResponse = (availableModels: unknown[]) =>
  frame({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-1", models: { availableModels } } });

const ACCOUNT_MODELS = [
  acpModel("auto", "Auto"),
  acpModel("claude-sonnet-5.5", "Claude Sonnet 5.5", "enabled"),
  acpModel("auto", "Auto"),
  acpModel("gpt-6.2-sol", "GPT-6.2 Sol", "disabled"),
  acpModel("gemini-4-neon", "Gemini 4 Neon", "unconfigured"),
  acpModel("mai-code-2"),
];

describe("toCopilotAdapterModels", () => {
  it("keeps usable models, dedupes by id and falls back to the id as label", () => {
    expect(toCopilotAdapterModels(ACCOUNT_MODELS)).toEqual([
      { id: "auto", label: "Auto" },
      { id: "claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
      { id: "mai-code-2", label: "mai-code-2" },
    ]);
  });

  it("tolerates junk input", () => {
    expect(toCopilotAdapterModels(undefined)).toEqual([]);
    expect(toCopilotAdapterModels([null, 3, {}, { modelId: "  " }])).toEqual([]);
  });
});

describe("parseCopilotAcpModels", () => {
  it("reads the session/new response and ignores the initialize reply and notifications", () => {
    const stdout = [
      frame({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
      frame({ jsonrpc: "2.0", method: "session/update", params: { id: 2 } }),
      sessionNewResponse([acpModel("auto", "Auto")]),
      "",
    ].join("\n");

    expect(parseCopilotAcpModels(stdout)).toEqual({ models: [{ id: "auto", label: "Auto" }], errorMessage: null });
  });

  it("surfaces an error answered for session/new", () => {
    const stdout = frame({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "Authentication required" } });

    expect(parseCopilotAcpModels(stdout)).toEqual({ models: [], errorMessage: "Authentication required" });
  });

  it("returns nothing for output that never answered", () => {
    expect(parseCopilotAcpModels("Welcome to Copilot\nnot json")).toEqual({ models: [], errorMessage: null });
  });
});

describe("copilot model discovery through a fake CLI", () => {
  const directories: string[] = [];
  let modelsCache: ModelsCache;

  beforeEach(() => {
    modelsCache = createModelsCache(discoverCopilotModels, fallbackModels);
  });

  afterEach(async () => {
    delete process.env.PAPERCLIP_COPILOT_COMMAND;
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  async function installFakeCopilot(frames: string[] = [frame({ jsonrpc: "2.0", id: 1, result: {} }), sessionNewResponse(ACCOUNT_MODELS)]) {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-copilot-models-"));
    directories.push(directory);
    const command = join(directory, "copilot");
    await writeFile(join(directory, "acp.jsonl"), `${frames.join("\n")}\n`);
    await writeFile(
      command,
      [
        "#!/bin/sh",
        'dir="$(dirname "$0")"',
        'cat > "$dir/stdin.txt"',
        'echo "$@" > "$dir/args.txt"',
        'echo "$NO_COLOR $COPILOT_AUTO_UPDATE" > "$dir/env.txt"',
        'echo called >> "$dir/calls.log"',
        'if [ -f "$dir/fail" ]; then echo "boom: not signed in" >&2; exit 1; fi',
        'cat "$dir/acp.jsonl"',
        'if [ -f "$dir/linger" ]; then exec sleep 30; fi',
        "",
      ].join("\n"),
    );
    await chmod(command, 0o755);
    process.env.PAPERCLIP_COPILOT_COMMAND = command;
    return {
      command,
      read: (name: string) => readFile(join(directory, name), "utf8"),
      calls: async () => (await readFile(join(directory, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).length,
      set: (name: string) => writeFile(join(directory, name), ""),
      unset: (name: string) => rm(join(directory, name), { force: true }),
    };
  }

  it("asks `copilot --acp` for initialize then session/new and returns the account's models", async () => {
    const fake = await installFakeCopilot();

    const discovered = await discoverCopilotModels({ command: fake.command });

    expect(discovered.map((model) => model.id)).toEqual(["auto", "claude-sonnet-5.5", "mai-code-2"]);
    expect((await fake.read("args.txt")).trim()).toBe("--acp");
    expect((await fake.read("env.txt")).trim()).toBe("1 false");
    const requests = (await fake.read("stdin.txt")).trim().split("\n").map((line) => JSON.parse(line));
    expect(requests.map((request) => [request.id, request.method])).toEqual([
      [1, "initialize"],
      [2, "session/new"],
    ]);
    expect(requests[1].params.mcpServers).toEqual([]);
  });

  it("returns the models of a CLI that answers and then lingers instead of exiting", async () => {
    const fake = await installFakeCopilot();
    await fake.set("linger");

    const discovered = await discoverCopilotModels({ command: fake.command, timeoutSec: 1 });

    expect(discovered.map((model) => model.id)).toContain("claude-sonnet-5.5");
  });

  it("explains why discovery failed", async () => {
    const failing = await installFakeCopilot();
    await failing.set("fail");
    await expect(discoverCopilotModels({ command: failing.command })).rejects.toThrow(
      "`copilot --acp` returned no models: boom: not signed in",
    );

    const refusing = await installFakeCopilot([
      frame({ jsonrpc: "2.0", id: 2, error: { message: "Authentication required" } }),
    ]);
    await expect(discoverCopilotModels({ command: refusing.command })).rejects.toThrow(
      "`copilot --acp` returned no models: Authentication required",
    );
  });

  it("caches the catalog and only re-asks the CLI on refresh", async () => {
    const fake = await installFakeCopilot();

    const first = await modelsCache.list();
    const second = await modelsCache.list();
    expect(second).toEqual(first);
    expect(await fake.calls()).toBe(1);

    await modelsCache.refresh();
    expect(await fake.calls()).toBe(2);
  });

  it("shares one CLI spawn between concurrent requests", async () => {
    const fake = await installFakeCopilot();

    const [a, b, c] = await Promise.all([modelsCache.list(), modelsCache.list(), modelsCache.refresh()]);

    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(await fake.calls()).toBe(1);
  });

  it("falls back to the built-in list on a cold start without a working CLI, and says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.PAPERCLIP_COPILOT_COMMAND = "__paperclip_missing_copilot_command__";

    try {
      expect(await modelsCache.list()).toEqual(fallbackModels);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[copilot-local\] Model discovery failed \(.+\); serving the built-in catalog\.$/));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps serving the last good catalog when a refresh fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = await installFakeCopilot();
    const good = await modelsCache.list();
    await fake.set("fail");

    try {
      const afterFailure = await modelsCache.refresh();

      expect(afterFailure).toEqual(good);
      expect(afterFailure).not.toEqual(fallbackModels);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("boom: not signed in"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("serving the last known catalog"));
    } finally {
      warn.mockRestore();
    }
    const callsAfterFailure = await fake.calls();
    await modelsCache.list();
    expect(await fake.calls()).toBe(callsAfterFailure);
  });
});

describe("createModelsCache expiry", () => {
  const first = [{ id: "first", label: "First" }];
  const second = [{ id: "second", label: "Second" }];
  const MINUTE_MS = 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks discovery again only once the ten-minute catalog has expired", async () => {
    const discover = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const cache = createModelsCache(discover, fallbackModels);

    expect(await cache.list()).toEqual(first);
    vi.advanceTimersByTime(9 * MINUTE_MS);
    expect(await cache.list()).toEqual(first);
    expect(discover).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * MINUTE_MS);
    expect(await cache.list()).toEqual(second);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("retries a failed discovery after fifteen seconds instead of on every request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const discover = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(first);
    const cache = createModelsCache(discover, fallbackModels);

    try {
      expect(await cache.list()).toEqual(fallbackModels);
      vi.advanceTimersByTime(14_000);
      expect(await cache.list()).toEqual(fallbackModels);
      expect(discover).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2_000);
      expect(await cache.list()).toEqual(first);
      expect(discover).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps separate state per cache", async () => {
    const one = createModelsCache(vi.fn().mockResolvedValue(first), fallbackModels);
    const other = createModelsCache(vi.fn().mockResolvedValue(second), fallbackModels);

    expect(await one.list()).toEqual(first);
    expect(await other.list()).toEqual(second);
  });
});

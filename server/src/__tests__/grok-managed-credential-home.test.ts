import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionGrants } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  runtimeCredential: vi.fn(),
  registerSubscription: vi.fn(),
  refreshSubscription: vi.fn(),
  reconcileCleanup: vi.fn(async () => {}),
  bindRetainedHome: vi.fn(() => () => {}),
  readLocalCredential: vi.fn(),
  resolveGrokHome: vi.fn(),
  hasUsableGrokAuth: vi.fn(),
}));

vi.mock("../services/ai-connections.js", async importActual => {
  const actual = await importActual<typeof import("../services/ai-connections.js")>();
  return {
    ...actual,
    aiConnectionService: () => ({
      select: mocks.select,
      runtimeCredential: mocks.runtimeCredential,
    }),
  };
});

vi.mock("../services/subscriptions.js", () => ({
  subscriptionService: () => ({
    register: mocks.registerSubscription,
  }),
}));

vi.mock("../services/subscription-refresh.js", () => ({
  refreshSubscriptionConnection: mocks.refreshSubscription,
}));

vi.mock("../services/retained-ai-credential-cleanup.js", () => ({
  bindRetainedAiCredentialHome: mocks.bindRetainedHome,
  reconcileRetainedAiCleanup: mocks.reconcileCleanup,
  retainAiCredentialCleanup: vi.fn(),
}));

vi.mock("../services/local-ai-credential-file.js", () => ({
  readLocalAiCredentialFile: mocks.readLocalCredential,
}));

vi.mock("@paperclipai/adapter-grok-local/server", async importActual => {
  const actual = await importActual<typeof import("@paperclipai/adapter-grok-local/server")>();
  return {
    ...actual,
    resolveManagedGrokHomeDir: mocks.resolveGrokHome,
    grokHomeHasUsableAuth: mocks.hasUsableGrokAuth,
  };
});

import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { prepareGrokRunnerCredentials } from "../services/native-runtime/grok-runner-credentials.js";
import * as runtimeExecution from "../services/heartbeat/runtime-execution.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("Grok managed AI credential home resolution", () => {
  it("canonicalizes symlinked OS temp directories when preparing managed Grok runtimes", async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-grok-tmpdir-")));
    tempRoots.push(base);
    const targetTmp = path.join(base, "real-tmp");
    const linkedTmp = path.join(base, "linked-tmp");
    await mkdir(targetTmp, { recursive: true });
    await symlink(targetTmp, linkedTmp, process.platform === "win32" ? "junction" : "dir");
    vi.spyOn(os, "tmpdir").mockReturnValue(linkedTmp);

    const ref = { configPath: "ai.credential", secretId: "secret-1", versionSelector: "latest" };
    mocks.select.mockResolvedValue({
      grant: { id: "grant-1", subjectUserId: "user-1", credentialSecretRefs: [ref] },
      connection: { id: "conn-1", name: "Grok sub", config: { ai: { provider: "xai", method: "subscription" } } },
      attribution: { provider: "xai", method: "subscription" },
    });
    mocks.runtimeCredential.mockResolvedValue(JSON.stringify({ accessToken: "grok-token" }));
    mocks.registerSubscription.mockResolvedValue("sub-1");

    const db = {
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn(() =>
            table === connectionGrants
              ? Promise.resolve([{ refs: [ref], status: "active" }])
              : { for: vi.fn(async () => [{ epoch: 1, version: 1 }]) },
          ),
        })),
      })),
    };

    const runtime = await prepareManagedAiRuntime(db as never, {
      companyId: "company-1",
      agentId: "agent-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      binding: { provider: "xai", method: "subscription", mode: "responsible_user" },
      config: { provider: "acpx", acpxAgent: "grok", model: "grok-4.7" },
    });

    try {
      expect(runtime.home).toBeDefined();
      expect(runtime.home).toBe(await realpath(runtime.home!));
      const grokHome = (runtime.config.env as Record<string, unknown>).GROK_HOME;
      expect(typeof grokHome).toBe("string");
      expect(grokHome).toBe(await realpath(String(grokHome)));
    } finally {
      await runtime.cleanup();
    }
  });

  it("falls back to company Grok home when managedHome is empty or whitespace", async () => {
    mocks.resolveGrokHome.mockReturnValue("/canonical/company/grok-home");
    mocks.hasUsableGrokAuth.mockResolvedValue(true);
    mocks.readLocalCredential.mockResolvedValue('{"accessToken":"company-token"}');

    const resolved = await prepareGrokRunnerCredentials({
      companyId: "company-1",
      remote: false,
      managedHome: "   ",
      environment: {},
    });

    expect(mocks.readLocalCredential).toHaveBeenCalledWith(path.join("/canonical/company/grok-home", "auth.json"));
    expect(resolved.home).toBe("/canonical/company/grok-home");
    expect(resolved.environment.PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET).toBe('{"accessToken":"company-token"}');
  });

  it("resolves managedAiCredentialHome from provider env or runtime home without stringifying undefined", () => {
    const resolver = (runtimeExecution as Record<string, unknown>).resolveManagedAiCredentialHome as
      | ((runtime: unknown, provider?: unknown) => string | undefined)
      | undefined;

    expect(typeof resolver).toBe("function");
    expect(resolver!({ config: { env: { GROK_HOME: "/canonical/grok/provider" } } }, { kind: "acpx", agent: "grok", model: "grok-4.7" })).toBe("/canonical/grok/provider");
    expect(resolver!({ config: { env: { GEMINI_HOME: "/canonical/gemini/provider", CODEX_HOME: "/canonical/codex/provider" } } }, { kind: "acpx", agent: "antigravity", model: "gemini-3" })).toBe("/canonical/gemini/provider");
    expect(resolver!({ home: "/canonical/base", config: { env: {} } }, { kind: "acpx", agent: "grok", model: "grok-4.7" })).toBe(path.join("/canonical/base", "provider"));
    expect(resolver!({ config: { env: {} } }, { kind: "acpx", agent: "grok", model: "grok-4.7" })).toBeUndefined();
    expect(resolver!(undefined, { kind: "acpx", agent: "grok", model: "grok-4.7" })).toBeUndefined();
  });
});

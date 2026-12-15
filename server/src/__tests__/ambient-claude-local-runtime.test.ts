import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  registerSubscription: vi.fn(),
  refreshSubscription: vi.fn(),
  runtimeCredential: vi.fn().mockResolvedValue(""),
  selection: {
    grant: {
      id: "11111111-1111-4111-8111-111111111111",
      subjectUserId: "alice",
      credentialSecretRefs: [],
    },
    connection: {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Ambient Claude fixture",
      config: { ai: { provider: "anthropic", method: "subscription", ambientLocalLogin: true } },
    },
    attribution: {
      connectionId: "33333333-3333-4333-8333-333333333333",
      grantId: "11111111-1111-4111-8111-111111111111",
      provider: "anthropic",
      method: "subscription",
      mode: "responsible_user",
      responsibleUserId: "alice",
    },
  },
}));

vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    select: async () => mocks.selection,
    runtimeCredential: mocks.runtimeCredential,
  }),
}));
vi.mock("../services/subscriptions.js", () => ({
  subscriptionService: () => ({ register: mocks.registerSubscription }),
}));
vi.mock("../services/subscription-refresh.js", () => ({
  refreshSubscriptionConnection: mocks.refreshSubscription,
}));

import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { resolveManagedAiCredentialHome } from "../services/heartbeat/runtime-execution.js";

describe("prepareManagedAiRuntime with ambientLocalLogin", () => {
  afterEach(() => vi.clearAllMocks());

  it("keeps CLAUDE_CONFIG_DIR and CLAUDE_CODE_OAUTH_TOKEN unset, skips HOME isolation, skips credential injection, and skips subscription attribution", async () => {
    const db = {} as unknown as Db;
    const prepared = await prepareManagedAiRuntime(db, {
      companyId: "company-1",
      agentId: "agent-1",
      adapterType: "claude_local",
      binding: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
      config: { env: { ANTHROPIC_API_KEY: "stale-key", CUSTOM_VAR: "keep-me" } },
      responsibleUserId: "alice",
    });
    try {
      const env = prepared.config.env as Record<string, unknown>;
      expect(env.ANTHROPIC_API_KEY).toBe("");
      expect(env.CUSTOM_VAR).toBe("keep-me");
      expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(env).not.toHaveProperty("HOME");
      expect(env).not.toHaveProperty("USERPROFILE");
      expect(env).not.toHaveProperty("XDG_CONFIG_HOME");
      expect(mocks.registerSubscription).not.toHaveBeenCalled();
      expect(mocks.refreshSubscription).not.toHaveBeenCalled();
      expect(prepared.attribution).not.toHaveProperty("subscriptionId");
    } finally {
      await prepared.cleanup();
    }
  });

  it("sets preconfigured homeMode for local paperclip_runner ACPX Claude and omits managedAiCredentialHome", async () => {
    const db = {} as unknown as Db;
    const prepared = await prepareManagedAiRuntime(db, {
      companyId: "company-1",
      agentId: "agent-1",
      adapterType: "paperclip_runner",
      binding: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
      config: { provider: "acpx", acpxAgent: "claude", env: { ANTHROPIC_API_KEY: "stale-key", CODEX_HOME: "" } },
      responsibleUserId: "alice",
    });
    try {
      expect(prepared.ambientLocalLogin).toBe(true);
      expect((prepared.config as Record<string, unknown>).homeMode).toBe("preconfigured");
      const env = prepared.config.env as Record<string, unknown>;
      expect(env.ANTHROPIC_API_KEY).toBe("");
      expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(env).not.toHaveProperty("HOME");
      expect(env).not.toHaveProperty("CODEX_HOME");
      expect(env).not.toHaveProperty("XDG_CONFIG_HOME");
      expect(env).not.toHaveProperty("XDG_DATA_HOME");
      expect(env).not.toHaveProperty("XDG_CACHE_HOME");
      expect(resolveManagedAiCredentialHome(prepared)).toBeUndefined();
    } finally {
      await prepared.cleanup();
    }
  });

  it("rejects paperclip_runner ACPX Claude when permission mode cannot use preconfigured home", async () => {
    const db = {} as unknown as Db;
    await expect(
      prepareManagedAiRuntime(db, {
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "paperclip_runner",
        binding: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
        config: { provider: "acpx", acpxAgent: "claude", acpxPermissionMode: "approve-paperclip" },
        responsibleUserId: "alice",
      }),
    ).rejects.toThrow(/approve-all/i);
  });

  it("rejects ambientLocalLogin on remote execution targets and unsupported adapters", async () => {
    const db = {} as unknown as Db;
    await expect(
      prepareManagedAiRuntime(db, {
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "paperclip_runner",
        binding: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
        config: { provider: "acpx", acpxAgent: "claude" },
        remoteExecutionTarget: true,
        responsibleUserId: "alice",
      }),
    ).rejects.toThrow(/remote environment/i);

    await expect(
      prepareManagedAiRuntime(db, {
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "opencode_local",
        binding: { provider: "anthropic", method: "subscription", mode: "responsible_user" },
        config: {},
        responsibleUserId: "alice",
      }),
    ).rejects.toThrow(/only supports Claude Code or Paperclip Runner Claude/i);
  });
});

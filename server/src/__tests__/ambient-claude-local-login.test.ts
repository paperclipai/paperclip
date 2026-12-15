import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionLoginIntent } from "@paperclipai/shared";

const mocks = vi.hoisted(() => ({
  testEnvironment: vi.fn(),
  save: vi.fn(),
  activity: vi.fn(),
}));

vi.mock("../adapters/index.js", () => ({
  requireServerAdapter: () => ({ testEnvironment: mocks.testEnvironment }),
}));
vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({ save: mocks.save }),
}));
vi.mock("../services/activity-log.js", () => ({
  logActivity: mocks.activity,
}));

import { ambientLocalBlankedEnv } from "../services/ai-connection-runtime.js";
import { localAiLoginService } from "../services/local-ai-login.js";

const personalAnthropicIntent: AiConnectionLoginIntent = {
  provider: "anthropic",
  method: "subscription",
  name: "Personal Claude",
  ownership: "personal",
  allAgents: true,
  agentIds: [],
};

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  vi.clearAllMocks();
});

describe("ambientLocalBlankedEnv", () => {
  it("blanks API key env vars while keeping CLAUDE_CONFIG_DIR and CLAUDE_CODE_OAUTH_TOKEN", () => {
    const env = ambientLocalBlankedEnv(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(env.ANTHROPIC_API_KEY).toBe("");
    expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });
});

describe("localAiLoginService.useExistingLogin", () => {
  it("rejects non-Windows platforms", async () => {
    setPlatform("linux");
    const svc = localAiLoginService({} as any);
    await expect(svc.useExistingLogin("company-1", "user-1", personalAnthropicIntent)).rejects.toThrow();
    expect(mocks.testEnvironment).not.toHaveBeenCalled();
  });

  it("rejects non-personal ownership on Windows", async () => {
    setPlatform("win32");
    const svc = localAiLoginService({} as any);
    await expect(
      svc.useExistingLogin("company-1", "user-1", { ...personalAnthropicIntent, ownership: "shared" }),
    ).rejects.toThrow();
    expect(mocks.testEnvironment).not.toHaveBeenCalled();
  });

  it("rejects non-Anthropic providers on Windows", async () => {
    setPlatform("win32");
    const svc = localAiLoginService({} as any);
    await expect(
      svc.useExistingLogin("company-1", "user-1", { ...personalAnthropicIntent, provider: "openai" }),
    ).rejects.toThrow();
    expect(mocks.testEnvironment).not.toHaveBeenCalled();
  });

  it("rejects when the claude_local environment probe fails", async () => {
    setPlatform("win32");
    mocks.testEnvironment.mockResolvedValue({
      adapterType: "claude_local",
      status: "fail",
      checks: [{ code: "claude_auth_required", level: "error", message: "Not logged in" }],
      testedAt: new Date().toISOString(),
    });
    const svc = localAiLoginService({} as any);
    await expect(svc.useExistingLogin("company-1", "user-1", personalAnthropicIntent)).rejects.toThrow();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("verifies with blanked auth env and saves with ambientLocalLogin: true when probe passes", async () => {
    setPlatform("win32");
    mocks.testEnvironment.mockResolvedValue({
      adapterType: "claude_local",
      status: "pass",
      checks: [{ code: "claude_hello_probe_passed", level: "info", message: "OK" }],
      testedAt: new Date().toISOString(),
    });
    mocks.save.mockResolvedValue({ id: "conn-1" });
    const svc = localAiLoginService({} as any);
    const result = await svc.useExistingLogin("company-1", "user-1", personalAnthropicIntent);
    expect(result).toEqual({ id: "conn-1" });
    expect(mocks.testEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "company-1",
        config: expect.objectContaining({
          managedAiConnection: { method: "subscription" },
          env: ambientLocalBlankedEnv(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]),
        }),
      }),
    );
    expect(mocks.save).toHaveBeenCalledWith(
      "company-1",
      "user-1",
      expect.objectContaining({ ...personalAnthropicIntent, ambientLocalLogin: true }),
      "",
      undefined,
      undefined,
      undefined,
    );
  });
});

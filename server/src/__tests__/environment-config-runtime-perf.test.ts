import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockResolvePluginSandboxProviderConfigSchema,
  mockResolveSecretValue,
  mockFetchActiveTemplateRow,
  mockApplyActiveTemplateRow,
} = vi.hoisted(() => ({
  mockResolvePluginSandboxProviderConfigSchema: vi.fn(),
  mockResolveSecretValue: vi.fn(),
  mockFetchActiveTemplateRow: vi.fn(),
  mockApplyActiveTemplateRow: vi.fn(),
}));

vi.mock("../services/plugin-environment-driver.js", () => ({
  resolvePluginSandboxProviderConfigSchema: mockResolvePluginSandboxProviderConfigSchema,
  validatePluginEnvironmentDriverConfig: vi.fn(),
  validatePluginSandboxProviderConfig: vi.fn(),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    resolveSecretValue: mockResolveSecretValue,
    resolveSecretValueForReadOnlyEnvironmentInspection: mockResolveSecretValue,
  }),
}));

vi.mock("../services/environment-custom-image-runtime.js", () => ({
  fetchActiveEnvironmentCustomImageTemplateRow: mockFetchActiveTemplateRow,
  applyActiveEnvironmentCustomImageTemplateRowForRuntime: mockApplyActiveTemplateRow,
}));

import { resolveEnvironmentDriverConfigForRuntime } from "../services/environment-config.js";

const SECRET_A = "11111111-1111-4111-8111-111111111111";
const SECRET_B = "22222222-2222-4222-8222-222222222222";

const TWO_SECRET_SCHEMA = {
  type: "object",
  properties: {
    apiKey: { type: "string", format: "secret-ref" },
    secondaryToken: { type: "string", format: "secret-ref" },
  },
};

describe("resolveEnvironmentDriverConfigForRuntime concurrency and error precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("overlaps schema fetch with active custom-image template lookup and resolves multiple secret refs in parallel", async () => {
    let stage1Arrived = 0;
    let releaseStage1!: () => void;
    const stage1Barrier = new Promise<void>((resolve) => {
      releaseStage1 = resolve;
    });

    mockResolvePluginSandboxProviderConfigSchema.mockImplementation(async () => {
      stage1Arrived += 1;
      if (stage1Arrived === 2) releaseStage1();
      await stage1Barrier;
      return TWO_SECRET_SCHEMA;
    });

    const fakeTemplateRow = { id: "tpl-1", templateRef: "snap-1" };
    mockFetchActiveTemplateRow.mockImplementation(async () => {
      stage1Arrived += 1;
      if (stage1Arrived === 2) releaseStage1();
      await stage1Barrier;
      return fakeTemplateRow;
    });

    let secretsArrived = 0;
    let releaseSecrets!: () => void;
    const secretsBarrier = new Promise<void>((resolve) => {
      releaseSecrets = resolve;
    });

    mockResolveSecretValue.mockImplementation(async (_companyId: string, secretId: string) => {
      secretsArrived += 1;
      if (secretsArrived === 2) releaseSecrets();
      await secretsBarrier;
      return secretId === SECRET_A ? "resolved-a" : "resolved-b";
    });

    mockApplyActiveTemplateRow.mockImplementation(async (_db: unknown, input: { row: unknown; runtimeConfig: Record<string, unknown> }) => ({
      ...input.runtimeConfig,
      snapshot: (input.row as { templateRef: string }).templateRef,
    }));

    const result = await resolveEnvironmentDriverConfigForRuntime(
      {} as never,
      "company-1",
      {
        id: "env-1",
        driver: "sandbox",
        config: {
          provider: "daytona",
          apiKey: SECRET_A,
          secondaryToken: SECRET_B,
          reuseLease: true,
        },
      },
      { heartbeatRunId: "run-1" },
    );

    expect(stage1Arrived).toBe(2);
    expect(secretsArrived).toBe(2);
    expect(mockApplyActiveTemplateRow).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      driver: "sandbox",
      config: expect.objectContaining({
        provider: "daytona",
        apiKey: "resolved-a",
        secondaryToken: "resolved-b",
        snapshot: "snap-1",
      }),
    });
  });

  it("preserves fail-closed error precedence when secret resolution fails alongside a template lookup error", async () => {
    mockResolvePluginSandboxProviderConfigSchema.mockResolvedValue(TWO_SECRET_SCHEMA);
    mockFetchActiveTemplateRow.mockRejectedValue(new Error("template lookup failed"));
    mockResolveSecretValue.mockRejectedValue(new Error("secret access denied"));

    const onResolvedCustomImageTemplate = vi.fn();
    await expect(
      resolveEnvironmentDriverConfigForRuntime(
        {} as never,
        "company-1",
        {
          id: "env-1",
          driver: "sandbox",
          config: {
            provider: "daytona",
            apiKey: SECRET_A,
            reuseLease: true,
          },
        },
        {
          heartbeatRunId: "run-1",
          onResolvedCustomImageTemplate,
        },
      ),
    ).rejects.toThrow("secret access denied");

    expect(mockApplyActiveTemplateRow).not.toHaveBeenCalled();
    expect(onResolvedCustomImageTemplate).not.toHaveBeenCalled();
  });
});

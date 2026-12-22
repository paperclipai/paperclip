import { describe, expect, it } from "vitest";
import { describeAzureFoundryConfig, environmentConnectionDetail } from "./environment-connection-detail";

describe("environmentConnectionDetail", () => {
  it("shows the host and user of an SSH environment", () => {
    expect(
      environmentConnectionDetail({ driver: "ssh", config: { host: "build.example.com", username: "deploy" } }),
    ).toBe("build.example.com · deploy");
  });

  it("falls back to placeholders when the SSH host or user is missing", () => {
    expect(environmentConnectionDetail({ driver: "ssh", config: {} })).toBe("SSH host · user");
  });

  it("shows mode, hosted agent, and serverless vs BYO-AKS badge for Azure Foundry sandboxes", () => {
    expect(
      environmentConnectionDetail({
        driver: "sandbox",
        config: {
          provider: "azure-foundry",
          mode: "computer",
          hostedAgentName: "paperclip-foundry-runner",
        },
      }),
    ).toBe("Azure Foundry Computer · paperclip-foundry-runner · Serverless Foundry Managed MicroVMs");

    expect(
      environmentConnectionDetail({
        driver: "sandbox",
        config: {
          provider: "azure-foundry",
          mode: "sandbox",
          hostedAgentName: "paperclip-aks-runner",
          aksResourceId:
            "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-ai/providers/Microsoft.ContainerService/managedClusters/aks-foundry",
        },
      }),
    ).toBe("Azure Foundry Sandbox · paperclip-aks-runner · Running on your AKS cluster (KataVmIsolation)");
  });

  it("describes Azure Foundry compute topology cleanly", () => {
    expect(describeAzureFoundryConfig({ mode: "computer" })).toEqual({
      mode: "computer",
      modeLabel: "Azure Foundry Computer",
      isByoAks: false,
      badge: "Serverless Foundry Managed MicroVMs",
      hostedAgentName: "paperclip-foundry-runner",
    });
  });

  it("shows nothing for other drivers", () => {
    expect(environmentConnectionDetail({ driver: "local", config: {} })).toBeNull();
    expect(
      environmentConnectionDetail({ driver: "sandbox", config: { provider: "e2b", template: "base" } }),
    ).toBeNull();
    expect(
      environmentConnectionDetail({ driver: "plugin", config: { pluginKey: "example.plugin", driverKey: "tasks" } }),
    ).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import type { JsonSchema } from "@paperclipai/shared";
import {
  applyAwsAgentCoreSavedConnectionSelection,
  applyAzureFoundrySavedConnectionSelection,
  buildEffectivePluginDriverConfigSchema,
  buildEffectiveSandboxConfigSchema,
  describeAwsAgentCoreConfig,
  describeAzureFoundryConfig,
  environmentConnectionDetail,
  hasLinkedAwsAgentCoreConnection,
  hasLinkedAzureFoundryConnection,
} from "./environment-connection-detail";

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

const azureFoundrySchema: JsonSchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["computer", "sandbox"], default: "computer" },
    connectionId: { type: "string", "x-paperclip-advanced": true },
    projectEndpoint: { type: "string" },
    hostedAgentName: { type: "string", default: "paperclip-foundry-runner" },
    authMode: {
      type: "string",
      enum: ["entra_service_principal", "api_key", "launcher_token"],
      default: "entra_service_principal",
    },
    tenantId: { type: "string" },
    clientId: { type: "string" },
    clientSecret: { type: "string", format: "secret-ref" },
    apiKey: { type: "string", format: "secret-ref", "x-paperclip-advanced": true },
    launcherSecret: { type: "string", format: "secret-ref", "x-paperclip-advanced": true },
    aksResourceId: { type: "string" },
    blobSnapshotEnabled: { type: "boolean", default: true },
    blobContainerUrl: { type: "string", "x-paperclip-advanced": true },
    blobSasToken: { type: "string", format: "secret-ref", "x-paperclip-advanced": true },
  },
  required: ["clientSecret"],
};

describe("Azure Foundry saved connection UI schema & selection helpers", () => {
  it("hides redundant clientSecret and apiKey fields and marks connection-owned fields readOnly when a Saved Microsoft Foundry Connection is linked", () => {
    const connId = "11111111-1111-4111-8111-111111111111";
    expect(hasLinkedAzureFoundryConnection("azure-foundry", { connectionId: connId })).toBe(true);
    expect(hasLinkedAzureFoundryConnection("azure-foundry", { connectionId: "   " })).toBe(false);
    expect(hasLinkedAzureFoundryConnection("daytona", { connectionId: connId })).toBe(false);

    const linkedSchema = buildEffectiveSandboxConfigSchema("azure-foundry", azureFoundrySchema, {
      connectionId: connId,
    });
    const linkedProps = linkedSchema?.properties as Record<string, Record<string, unknown>>;

    expect(linkedProps.clientSecret).toBeUndefined();
    expect(linkedProps.apiKey).toBeUndefined();
    expect(linkedSchema?.required).toEqual([]);
    expect(linkedProps.launcherSecret).toBeDefined();
    expect(linkedProps.launcherSecret?.readOnly).not.toBe(true);
    expect(linkedProps.blobSasToken).toBeDefined();
    expect(linkedProps.mode?.readOnly).not.toBe(true);
    expect(linkedProps.hostedAgentName?.readOnly).not.toBe(true);
    expect(linkedProps.projectEndpoint?.readOnly).toBe(true);
    expect(linkedProps.authMode?.readOnly).toBe(true);
    expect(linkedProps.tenantId?.readOnly).toBe(true);
    expect(linkedProps.clientId?.readOnly).toBe(true);
    expect(linkedProps.aksResourceId?.readOnly).toBe(true);
    expect(linkedProps.blobContainerUrl?.readOnly).toBe(true);

    const manualSchema = buildEffectiveSandboxConfigSchema("azure-foundry", azureFoundrySchema, {});
    expect(manualSchema).toBe(azureFoundrySchema);
    const manualProps = manualSchema?.properties as Record<string, Record<string, unknown>>;
    expect(manualProps.clientSecret).toBeDefined();
    expect(manualProps.apiKey).toBeDefined();
    expect(manualProps.projectEndpoint?.readOnly).not.toBe(true);
  });

  it("clears stale manual clientSecret/apiKey when selecting a saved connection and cleans connectionId when returning to manual mode", () => {
    const connId = "11111111-1111-4111-8111-111111111111";
    const tenantId = "22222222-2222-4222-8222-222222222222";
    const clientId = "33333333-3333-4333-8333-333333333333";

    const selected = applyAzureFoundrySavedConnectionSelection(
      {
        mode: "sandbox",
        hostedAgentName: "custom-runner",
        clientSecret: { type: "secret_ref", secretId: "44444444-4444-4444-8444-444444444444", version: "latest" },
        apiKey: "stale-manual-api-key",
        launcherSecret: "keep-launcher-secret",
      },
      connId,
      {
        projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/prod",
        authMode: "entra_service_principal",
        tenantId,
        clientId,
        blobAccountUrl: "https://contosoblob.blob.core.windows.net/",
        blobContainer: "snapshots",
      },
    );

    expect(selected).toEqual({
      mode: "sandbox",
      hostedAgentName: "custom-runner",
      launcherSecret: "keep-launcher-secret",
      connectionId: connId,
      projectEndpoint: "https://contoso.services.ai.azure.com/api/projects/prod",
      authMode: "entra_service_principal",
      tenantId,
      clientId,
      blobContainerUrl: "https://contosoblob.blob.core.windows.net/snapshots",
    });
    expect(selected).not.toHaveProperty("clientSecret");
    expect(selected).not.toHaveProperty("apiKey");

    const backToManual = applyAzureFoundrySavedConnectionSelection(selected, "");
    expect(backToManual).toEqual({
      mode: "sandbox",
      hostedAgentName: "custom-runner",
      launcherSecret: "keep-launcher-secret",
      authMode: "entra_service_principal",
    });
    expect(backToManual).not.toHaveProperty("connectionId");
    expect(backToManual).not.toHaveProperty("projectEndpoint");
  });
});

describe("AWS Bedrock AgentCore & BYOC Computer UI helpers", () => {
  it("describes AWS AgentCore sandbox and BYOC Agent Computer topologies cleanly", () => {
    expect(describeAwsAgentCoreConfig({ mode: "computer", region: "us-east-1" })).toEqual({
      mode: "computer",
      modeLabel: "AWS AgentCore Computer",
      isByoEks: false,
      badge: "Serverless AgentCore Runtime MicroVMs",
      region: "us-east-1",
    });

    expect(
      environmentConnectionDetail({
        driver: "sandbox",
        config: {
          provider: "aws-agentcore",
          mode: "sandbox",
          region: "us-west-2",
          eksClusterArn: "arn:aws:eks:us-west-2:123456789012:cluster/byo-eks",
        },
      }),
    ).toBe("AWS AgentCore Sandbox · us-west-2 · Running on your EKS cluster");

    expect(
      environmentConnectionDetail({
        driver: "plugin",
        config: {
          pluginKey: "paperclip-cloud.plugin-byoc",
          driverKey: "byoc-computer",
          driverConfig: {
            cloudProvider: "aws-byo-eks",
            launcherOrigin: "https://computer.eks.example.com",
          },
        },
      }),
    ).toBe("BYOC Agent Computer (aws-byo-eks) · https://computer.eks.example.com");
  });

  it("hides manual AWS secret fields when a saved AWS connection is linked and normalizes plugin secret-ref anyOf schemas", () => {
    const connId = "11111111-1111-4111-8111-111111111111";
    const awsSchema: JsonSchema = {
      type: "object",
      properties: {
        connectionId: { type: "string" },
        region: { type: "string" },
        runtimeArn: { type: "string" },
        authMode: { type: "string" },
        accessKeyId: { type: "string" },
        secretAccessKey: { type: "string" },
        sessionToken: { type: "string" },
        eksClusterArn: { type: "string" },
      },
      required: ["region", "secretAccessKey"],
    };

    expect(hasLinkedAwsAgentCoreConnection("aws-agentcore", { connectionId: connId })).toBe(true);
    const linked = buildEffectiveSandboxConfigSchema("aws-agentcore", awsSchema, {
      connectionId: connId,
    });
    const props = linked?.properties as Record<string, Record<string, unknown>>;
    expect(props.accessKeyId).toBeUndefined();
    expect(props.secretAccessKey).toBeUndefined();
    expect(props.sessionToken).toBeUndefined();
    expect(props.region?.readOnly).toBe(true);
    expect(props.runtimeArn?.readOnly).not.toBe(true);
    expect(linked?.required).toEqual(["region"]);

    const selected = applyAwsAgentCoreSavedConnectionSelection(
      {
        mode: "computer",
        runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runner_1",
        accessKeyId: "AKIAEXAMPLE123456789",
        secretAccessKey: "stale-secret",
      },
      connId,
      {
        region: "us-east-1",
        authMode: "iam_role_oidc",
        eksClusterArn: "arn:aws:eks:us-east-1:123456789012:cluster/byo-eks",
      },
    );
    expect(selected).toEqual({
      mode: "computer",
      runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runner_1",
      connectionId: connId,
      authMode: "aws_sigv4",
      region: "us-east-1",
      eksClusterArn: "arn:aws:eks:us-east-1:123456789012:cluster/byo-eks",
    });

    const pluginSchema = buildEffectivePluginDriverConfigSchema({
      type: "object",
      properties: {
        launcherOrigin: { type: "string" },
        launcherToken: {
          description: "Bearer token",
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                type: { type: "string" },
                secretId: { type: "string" },
              },
            },
          ],
        },
      },
    });
    const pluginProps = pluginSchema?.properties as Record<string, Record<string, unknown>>;
    expect(pluginProps.launcherToken).toEqual({
      description: "Bearer token",
      type: "string",
      format: "secret-ref",
    });
  });
});

import { describe, expect, it } from "vitest";
import type { ConnectionMethodDef, ToolApplication, ToolConnection } from "@paperclipai/shared";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import { oauthConnectionMatchesMethod, reusableOAuthConnection } from "./oauthDraftMatching";

describe("reusable OAuth draft matching by connection method", () => {
  const managedMethod: ConnectionMethodDef = {
    key: "managed",
    label: "Sign in with Buffer",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["platform_shared"],
    oauthStrategy: "paperclip_cloud_connector",
    connectorProfile: "buffer.mcp",
    whenToUse: "Managed sign-in",
    guidanceMd: "Managed Buffer sign-in.",
    riskTier: "S4",
  };
  const dcrMethod: ConnectionMethodDef = {
    key: "mcp-oauth",
    label: "Sign in with Buffer (local OAuth)",
    transport: "mcp_remote",
    auth: "oauth",
    ownershipModes: ["dcr"],
    whenToUse: "Local DCR sign-in",
    guidanceMd: "Local Buffer OAuth sign-in.",
    riskTier: "S4",
  };
  const apiKeyMethod: ConnectionMethodDef = {
    key: "mcp-api-key",
    label: "Use a Buffer API key",
    transport: "mcp_remote",
    auth: "api_key",
    ownershipModes: ["customer"],
    whenToUse: "API key",
    guidanceMd: "Use a personal Buffer API key.",
    riskTier: "S4",
  };
  const gmailReadMethod = getConnectableAppDefinition("gmail")!.methods.find((m) => m.key === "paperclip-read")!;
  const gmailDraftMethod = getConnectableAppDefinition("gmail")!.methods.find((m) => m.key === "paperclip-draft")!;

  const bufferApp = {
    id: "app-buffer",
    companyId: "company-1",
    applicationKey: "app-gallery:buffer:1",
    status: "draft",
    metadata: { sourceTemplateKey: "buffer" },
  } as unknown as ToolApplication;

  const staleDcrDraft = {
    id: "conn-dcr-draft",
    companyId: "company-1",
    applicationId: "app-buffer",
    status: "draft",
    authKind: "oauth",
    ownership: "customer",
    config: { sourceTemplateKey: "buffer", connectionMethodKey: "mcp-oauth" },
    transportConfig: { sourceTemplateKey: "buffer", connectionMethodKey: "mcp-oauth" },
  } as unknown as ToolConnection;

  const staleManagedDraft = {
    id: "conn-managed-draft",
    companyId: "company-1",
    applicationId: "app-buffer",
    status: "draft",
    authKind: "oauth",
    ownership: "platform_shared",
    config: {
      sourceTemplateKey: "buffer",
      connectionMethodKey: "managed",
      oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "buffer.mcp" },
    },
    transportConfig: {
      sourceTemplateKey: "buffer",
      connectionMethodKey: "managed",
      oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "buffer.mcp" },
    },
  } as unknown as ToolConnection;

  it("refuses to reuse a stale DCR draft for a managed OAuth method and vice versa", () => {
    expect(oauthConnectionMatchesMethod(staleDcrDraft, managedMethod)).toBe(false);
    expect(oauthConnectionMatchesMethod(staleManagedDraft, dcrMethod)).toBe(false);
    expect(oauthConnectionMatchesMethod(staleManagedDraft, apiKeyMethod)).toBe(false);
    expect(oauthConnectionMatchesMethod(staleDcrDraft, dcrMethod)).toBe(true);
    expect(oauthConnectionMatchesMethod(staleManagedDraft, managedMethod)).toBe(true);
  });

  it("rejects mismatched managed connector profiles and skips stale drafts to find a matching one", () => {
    const gmailReadDraft = {
      id: "conn-gmail-read",
      companyId: "company-1",
      applicationId: "app-gmail",
      status: "draft",
      authKind: "oauth",
      ownership: "platform_shared",
      config: {
        sourceTemplateKey: "gmail",
        connectionMethodKey: "paperclip-read",
        oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "gmail.read" },
      },
      transportConfig: {
        sourceTemplateKey: "gmail",
        connectionMethodKey: "paperclip-read",
        oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "gmail.read" },
      },
    } as unknown as ToolConnection;

    expect(oauthConnectionMatchesMethod(gmailReadDraft, gmailDraftMethod)).toBe(false);
    expect(oauthConnectionMatchesMethod(gmailReadDraft, gmailReadMethod)).toBe(true);

    expect(
      reusableOAuthConnection("buffer", [bufferApp], [staleDcrDraft], { method: managedMethod }),
    ).toBeNull();
    expect(
      reusableOAuthConnection("buffer", [bufferApp], [staleManagedDraft], { method: dcrMethod }),
    ).toBeNull();
    expect(
      reusableOAuthConnection("buffer", [bufferApp], [staleManagedDraft], { method: apiKeyMethod }),
    ).toBeNull();
    expect(
      reusableOAuthConnection("buffer", [bufferApp], [staleDcrDraft, staleManagedDraft], { method: managedMethod })?.id,
    ).toBe("conn-managed-draft");
    expect(
      reusableOAuthConnection("buffer", [bufferApp], [staleManagedDraft], { method: null }),
    ).toBeNull();
  });

  it("preserves reuse for legacy OAuth drafts without connectionMethodKey when ownership strategy matches", () => {
    const legacyDcrDraft = {
      id: "conn-legacy-dcr",
      companyId: "company-1",
      applicationId: "app-buffer",
      status: "draft",
      authKind: "oauth",
      ownership: "dcr",
      config: { sourceTemplateKey: "buffer" },
      transportConfig: { sourceTemplateKey: "buffer" },
    } as unknown as ToolConnection;

    expect(oauthConnectionMatchesMethod(legacyDcrDraft, dcrMethod)).toBe(true);
    expect(oauthConnectionMatchesMethod(legacyDcrDraft, managedMethod)).toBe(false);
  });
});

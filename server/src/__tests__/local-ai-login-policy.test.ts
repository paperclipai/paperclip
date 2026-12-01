import { describe, expect, it } from "vitest";
import { supportsHostedGoogleAiLogin, supportsLocalAiLogin } from "../services/local-ai-login-policy.js";
describe("server-host subscription login policy", () => {
  it("permits private self-hosted instances and explicit trusted hosts", () => {
    expect(supportsLocalAiLogin({ deploymentMode: "local_trusted", deploymentExposure: "private" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "private" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "trusted-host" })).toBe(true);
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "", localAiLoginTrustedHost: false })).toBe(false);
  });

  it("permits a sign-in-only opt-in on authenticated public deployments", () => {
    expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "", localAiLoginTrustedHost: true })).toBe(true);
    const previous = process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST;
    try {
      process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST = "true";
      expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(true);
      process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST = "1";
      expect(supportsLocalAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST;
      else process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST = previous;
    }
  });

  it("permits hosted Google Antigravity sign-in even on authenticated public deployments", () => {
    expect(supportsHostedGoogleAiLogin({ deploymentMode: "authenticated", deploymentExposure: "public", trustedLocalStdioRuntimeHost: "" })).toBe(true);
    expect(supportsHostedGoogleAiLogin({ deploymentMode: "local_trusted", deploymentExposure: "private" })).toBe(true);
  });
});

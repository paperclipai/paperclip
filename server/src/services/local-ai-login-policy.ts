import type { DeploymentMode, DeploymentExposure } from "@paperclipai/shared";

export type LocalAiLoginPolicyOptions = {
  deploymentMode?: DeploymentMode;
  deploymentExposure?: DeploymentExposure;
  trustedLocalStdioRuntimeHost?: string | null;
  /**
   * Opt-in for single-operator public hosts: allow server-host subscription
   * sign-in without also trusting local stdio MCP runtimes. Defaults to
   * PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST=true.
   */
  localAiLoginTrustedHost?: boolean;
};

function localAiLoginTrustedByEnv() {
  return process.env.PAPERCLIP_LOCAL_AI_LOGIN_TRUSTED_HOST?.trim().toLowerCase() === "true";
}

/** Same server-host boundary as local stdio runtimes, plus a narrower sign-in-only opt-in. */
export function supportsLocalAiLogin(options: LocalAiLoginPolicyOptions) {
  return options.deploymentMode !== "authenticated" || options.deploymentExposure !== "public" ||
    (options.localAiLoginTrustedHost ?? localAiLoginTrustedByEnv()) || Boolean(
      options.trustedLocalStdioRuntimeHost ?? process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST ?? process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST,
    );
}

/**
 * Antigravity Google sign-in launches Paperclip's pinned, isolated
 * `agy_acp_server.par` closure with a private per-attempt home rather than
 * touching an ambient host CLI, so authenticated public deployments can safely
 * relay the user's pasted loopback redirect.
 */
export function supportsHostedGoogleAiLogin(_options: LocalAiLoginPolicyOptions = {}) {
  return true;
}

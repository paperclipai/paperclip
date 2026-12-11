import { afterEach, describe, expect, it, vi } from "vitest";
import { githubChatHomepageUrl, githubChatIdentityCallbackUrl, githubChatManifestCallbackUrl, githubChatResumeUrl } from "./chat-github-urls.js";
import { slackChatOAuthCallbackUrl, slackManagedOAuthCallbackUrl } from "./connectors/slack/setup/callback-urls.js";

const origin = "https://paperclip.example.test";

describe("chat callback URLs under a base path", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("puts the base path in both Slack OAuth callbacks", () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");

    expect(slackChatOAuthCallbackUrl(origin)).toBe(`${origin}/_paperclip/api/chat-slack/oauth/callback`);
    expect(slackManagedOAuthCallbackUrl(origin)).toBe(`${origin}/_paperclip/api/chat-slack/managed/oauth/callback`);
  });

  it("keeps both Slack OAuth callbacks at the host root without a base path", () => {
    expect(slackChatOAuthCallbackUrl(origin)).toBe(`${origin}/api/chat-slack/oauth/callback`);
    expect(slackManagedOAuthCallbackUrl(origin)).toBe(`${origin}/api/chat-slack/managed/oauth/callback`);
  });

  it("puts the base path in every GitHub registration URL", () => {
    expect(githubChatHomepageUrl(origin, "/_paperclip")).toBe(`${origin}/_paperclip`);
    expect(githubChatManifestCallbackUrl(origin, "/_paperclip")).toBe(`${origin}/_paperclip/api/chat-github/manifest/callback`);
    expect(githubChatIdentityCallbackUrl(origin, "/_paperclip")).toBe(`${origin}/_paperclip/api/chat-github/identity/callback`);
    expect(githubChatResumeUrl(origin, "PAP", "endpoint-1", { basePath: "/_paperclip" }))
      .toBe(`${origin}/_paperclip/PAP/apps/chat/connect?provider=github&resume=endpoint-1`);
    expect(githubChatResumeUrl(origin, "PAP", "bot-1", { purpose: "chat", basePath: "/_paperclip" }))
      .toBe(`${origin}/_paperclip/PAP/apps/chat/connect?provider=github&purpose=chat&resume=bot-1`);
  });

  it("falls back to a root-relative resume link under the base path when no origin is configured", () => {
    expect(githubChatResumeUrl(null, "PAP", "bot-1", { purpose: "chat", basePath: "/_paperclip" }))
      .toBe("/_paperclip/PAP/apps/chat/connect?provider=github&purpose=chat&resume=bot-1");
  });

  it("builds the same GitHub registration URLs as before without a base path", () => {
    expect(githubChatHomepageUrl(origin, "")).toBe(origin);
    expect(githubChatManifestCallbackUrl(origin, "")).toBe(`${origin}/api/chat-github/manifest/callback`);
    expect(githubChatIdentityCallbackUrl(origin, "")).toBe(`${origin}/api/chat-github/identity/callback`);
    expect(githubChatResumeUrl(origin, "PAP", "endpoint-1", { basePath: "" }))
      .toBe(`${origin}/PAP/apps/chat/connect?provider=github&resume=endpoint-1`);
  });
});

import { describe, expect, it } from "vitest";
import {
  buildGitHubAppSettingsUrl,
  buildGitHubInstallationSettingsUrl,
  gitHubAppConfigureUrl,
  safeGitHubAppSettingsUrl,
} from "./index.js";

function githubAppConnection(overrides: {
  transport?: string;
  config?: Record<string, unknown>;
  transportConfig?: Record<string, unknown>;
} = {}) {
  return {
    transport: overrides.transport ?? "mcp_remote",
    config: {
      sourceTemplateKey: "github",
      connectionMethodKey: "github-app",
      methodConfig: { appId: "6343789", installationId: "196060544" },
      ...overrides.config,
    },
    transportConfig: overrides.transportConfig ?? {},
  };
}

describe("gitHubAppConfigureUrl", () => {
  it("validates safe GitHub App settings URLs and rejects untrusted hosts or query strings", () => {
    expect(
      safeGitHubAppSettingsUrl(
        "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
      ),
    ).toBe("https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot");
    expect(
      safeGitHubAppSettingsUrl("https://github.com/settings/apps/my-bot"),
    ).toBe("https://github.com/settings/apps/my-bot");
    expect(
      safeGitHubAppSettingsUrl("https://evil.example/settings/apps/my-bot"),
    ).toBeUndefined();
    expect(
      safeGitHubAppSettingsUrl("https://github.com/settings/apps/my-bot?next=https://evil.example"),
    ).toBeUndefined();
  });

  it("builds app and installation settings URLs for organizations and personal accounts", () => {
    expect(
      buildGitHubAppSettingsUrl({
        appSlug: "paperclip-support-bot",
        appOwnerType: "organization",
        appOwnerLogin: "paperclipai",
      }),
    ).toBe("https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot");
    expect(
      buildGitHubAppSettingsUrl({
        appSlug: "my-bot",
        appOwnerType: "personal",
      }),
    ).toBe("https://github.com/settings/apps/my-bot");
    expect(
      buildGitHubInstallationSettingsUrl({
        installationId: "196060544",
        accountType: "organization",
        accountLogin: "paperclipai",
      }),
    ).toBe("https://github.com/organizations/paperclipai/settings/installations/196060544");
    expect(
      buildGitHubInstallationSettingsUrl({
        installationId: "196060544",
        accountType: "personal",
      }),
    ).toBe("https://github.com/settings/installations/196060544");
  });

  it("prefers the cached organization installation settings URL when available", () => {
    const url = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          githubApp: {
            appSlug: "paperclip-support-bot",
            appOwnerType: "organization",
            appOwnerLogin: "paperclipai",
            appSettingsUrl:
              "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
            installationId: "196060544",
            installationAccountLogin: "paperclipai",
            installationAccountType: "organization",
            installationSettingsUrl:
              "https://github.com/organizations/paperclipai/settings/installations/196060544",
          },
        },
      }),
    );
    expect(url).toBe(
      "https://github.com/organizations/paperclipai/settings/installations/196060544",
    );
  });

  it("derives the org installation URL from cached account metadata when html_url is missing or untrusted", () => {
    const url = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          githubApp: {
            installationId: "196060544",
            installationAccountLogin: "paperclipai",
            installationAccountType: "organization",
            installationSettingsUrl: "https://evil.example/settings/installations/196060544",
          },
        },
      }),
    );
    expect(url).toBe(
      "https://github.com/organizations/paperclipai/settings/installations/196060544",
    );
  });

  it("uses appSettingsUrl when no installation is pinned or resolved", () => {
    const url = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          methodConfig: { appId: "6343789" },
          githubApp: {
            appSlug: "paperclip-support-bot",
            appOwnerType: "organization",
            appOwnerLogin: "paperclipai",
            appSettingsUrl:
              "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
          },
        },
      }),
    );
    expect(url).toBe(
      "https://github.com/organizations/paperclipai/settings/apps/paperclip-support-bot",
    );
  });

  it("falls back to https://github.com/settings/installations/<id> when only methodConfig.installationId is stored", () => {
    expect(gitHubAppConfigureUrl(githubAppConnection())).toBe(
      "https://github.com/settings/installations/196060544",
    );
  });

  it("ignores stale installation metadata when pinned methodConfig.installationId changed", () => {
    const url = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          methodConfig: { appId: "6343789", installationId: "999999" },
          githubApp: {
            installationId: "196060544",
            installationAccountLogin: "old-org",
            installationAccountType: "organization",
            installationSettingsUrl:
              "https://github.com/organizations/old-org/settings/installations/196060544",
          },
        },
      }),
    );
    expect(url).toBe("https://github.com/settings/installations/999999");
  });

  it("ignores stale cached metadata when methodConfig.appId changed", () => {
    const pinnedUrl = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          methodConfig: { appId: "9999999", installationId: "196060544" },
          githubApp: {
            appId: "6343789",
            appSlug: "old-app",
            appOwnerType: "organization",
            appOwnerLogin: "old-org",
            appSettingsUrl: "https://github.com/organizations/old-org/settings/apps/old-app",
            installationId: "196060544",
            installationAccountLogin: "old-org",
            installationAccountType: "organization",
            installationSettingsUrl:
              "https://github.com/organizations/old-org/settings/installations/196060544",
          },
        },
      }),
    );
    expect(pinnedUrl).toBe("https://github.com/settings/installations/196060544");

    const unpinnedUrl = gitHubAppConfigureUrl(
      githubAppConnection({
        config: {
          methodConfig: { appId: "9999999" },
          githubApp: {
            appId: "6343789",
            appSlug: "old-app",
            appSettingsUrl: "https://github.com/organizations/old-org/settings/apps/old-app",
            installationId: "196060544",
            installationSettingsUrl:
              "https://github.com/organizations/old-org/settings/installations/196060544",
          },
        },
      }),
    );
    expect(unpinnedUrl).toBeNull();
  });

  it("returns null for non-GitHub-App connections or when no installation/app metadata exists", () => {
    expect(
      gitHubAppConfigureUrl(
        githubAppConnection({
          config: { connectionMethodKey: "managed" },
        }),
      ),
    ).toBeNull();
    expect(
      gitHubAppConfigureUrl(
        githubAppConnection({
          config: { connectionMethodKey: "mcp-key" },
        }),
      ),
    ).toBeNull();
    expect(
      gitHubAppConfigureUrl(
        githubAppConnection({
          config: { sourceTemplateKey: "linear", connectionMethodKey: "github-app" },
        }),
      ),
    ).toBeNull();
    expect(
      gitHubAppConfigureUrl(
        githubAppConnection({
          transport: "local_stdio",
        }),
      ),
    ).toBeNull();
    expect(
      gitHubAppConfigureUrl(
        githubAppConnection({
          config: { methodConfig: { appId: "6343789" } },
        }),
      ),
    ).toBeNull();
  });
});

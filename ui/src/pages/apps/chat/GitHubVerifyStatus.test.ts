import { describe, expect, it } from "vitest";
import type {
  GitHubAppWizardState,
  GitHubVerificationCheckCode,
} from "@paperclipai/shared";
import {
  deriveGitHubVerifyView,
  shouldPollGitHubVerify,
  type GitHubVerifyBotContext,
} from "./GitHubVerifyStatus";

const baseBot: GitHubVerifyBotContext = {
  id: "endpoint-1",
  setup: {
    webhookVerifiedAt: "2026-10-10T00:00:00Z",
    github: {
      installationUrl: "https://github.com/apps/maya-reviews/installations/new",
      managementUrl:
        "https://github.com/organizations/acme/settings/installations/12345",
    },
  },
};

function makeState(
  overrides: Partial<GitHubAppWizardState>,
): GitHubAppWizardState {
  return {
    endpointId: "endpoint-1",
    state: "verify",
    installationUrl: "https://github.com/apps/maya-reviews/installations/new",
    managementUrl:
      "https://github.com/organizations/acme/settings/installations/12345",
    verification: { ready: false, checks: [] },
    ...overrides,
  };
}

describe("deriveGitHubVerifyView", () => {
  it("handles every GitHubVerificationCheckCode explicitly", () => {
    const cases: Record<
      GitHubVerificationCheckCode,
      {
        key: string;
        label: string;
        expectedMode: "waiting" | "error";
        expectedHeading?: string;
        expectedPrimaryHref?: string;
        expectedPrimaryLabel?: string;
        botOverride?: GitHubVerifyBotContext;
      }
    > = {
      webhook_pending: {
        key: "webhook",
        label: "Signed webhook delivery",
        expectedMode: "waiting",
        botOverride: {
          ...baseBot,
          setup: { ...baseBot.setup, webhookVerifiedAt: null },
        },
      },
      delivery_unverified: {
        key: "delivery",
        label: "Signed webhook delivery",
        expectedMode: "error",
        expectedHeading: "Signed webhook delivery",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
        botOverride: {
          ...baseBot,
          setup: { ...baseBot.setup, webhookVerifiedAt: null },
        },
      },
      app_identity_mismatch: {
        key: "app",
        label: "GitHub App identity",
        expectedMode: "error",
        expectedHeading: "GitHub App identity",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      installation_missing: {
        key: "permissions",
        label: "Review installation permissions",
        expectedMode: "error",
        expectedHeading: "GitHub App installation is missing",
        expectedPrimaryHref:
          "https://github.com/apps/maya-reviews/installations/new",
        expectedPrimaryLabel: "Install App on GitHub",
      },
      installation_suspended: {
        key: "permissions",
        label: "Review installation permissions",
        expectedMode: "error",
        expectedHeading: "GitHub App installation is suspended",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      permissions_missing: {
        key: "permissions",
        label: "Review installation permissions",
        expectedMode: "error",
        expectedHeading: "GitHub App permissions need approval",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      permissions_required: {
        key: "repositories",
        label: "Enabled repositories",
        expectedMode: "error",
        expectedHeading: "GitHub App permissions need approval",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      no_installation_repositories: {
        key: "repositories",
        label: "Enabled repositories",
        expectedMode: "error",
        expectedHeading: "No repositories granted on GitHub",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      no_enabled_repositories: {
        key: "repositories",
        label: "Enabled repositories",
        expectedMode: "error",
        expectedHeading: "No repositories enabled in Paperclip",
        expectedPrimaryHref: "/apps/chat/endpoint-1/access",
        expectedPrimaryLabel: "Open Access settings",
      },
      repositories_sync_failed: {
        key: "repositories",
        label: "Enabled repositories",
        expectedMode: "error",
        expectedHeading: "Could not load repositories from GitHub",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      repositories_inaccessible: {
        key: "repositories",
        label: "Enabled repositories",
        expectedMode: "error",
        expectedHeading: "GitHub denied access to selected repositories",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      runtime_unsupported: {
        key: "runtime",
        label: "Agent runtime supports bot tools",
        expectedMode: "error",
        expectedHeading: "Agent runtime supports bot tools",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      sandbox_required: {
        key: "isolation",
        label: "Isolated sandbox",
        expectedMode: "error",
        expectedHeading: "Isolated sandbox",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
      tools_missing: {
        key: "tools",
        label: "Assigned agent tools",
        expectedMode: "error",
        expectedHeading: "Assigned agent tools",
        expectedPrimaryHref:
          "https://github.com/organizations/acme/settings/installations/12345",
        expectedPrimaryLabel: "Manage GitHub App installation",
      },
    };

    for (const [code, spec] of Object.entries(cases) as Array<
      [GitHubVerificationCheckCode, (typeof cases)[GitHubVerificationCheckCode]]
    >) {
      const view = deriveGitHubVerifyView(
        makeState({
          verification: {
            ready: false,
            checks: [
              {
                key: spec.key,
                label: spec.label,
                ok: false,
                code,
                detail: `Detail for ${code}`,
              },
            ],
          },
        }),
        spec.botOverride ?? baseBot,
        false,
        false,
      );
      expect(view.mode, `code=${code}`).toBe(spec.expectedMode);
      if (view.mode === "error") {
        expect(view.heading, `code=${code}`).toBe(spec.expectedHeading);
        expect(view.links[0]?.href, `code=${code}`).toBe(spec.expectedPrimaryHref);
        expect(view.links[0]?.label, `code=${code}`).toBe(
          spec.expectedPrimaryLabel,
        );
      }
    }
  });

  it("pairs the management label with managementUrl when installation_missing has no safe installUrl", () => {
    const view = deriveGitHubVerifyView(
      makeState({
        installationUrl: "https://evil.example/apps/maya-reviews/installations/new",
        managementUrl:
          "https://github.com/organizations/acme/settings/installations/12345",
        verification: {
          ready: false,
          checks: [
            {
              key: "permissions",
              label: "Review installation permissions",
              ok: false,
              code: "installation_missing",
              detail: "Install the App on GitHub, then try again.",
            },
          ],
        },
      }),
      {
        id: "endpoint-1",
        setup: {
          webhookVerifiedAt: "2026-10-10T00:00:00Z",
          github: {
            installationUrl: null,
            managementUrl:
              "https://github.com/organizations/acme/settings/installations/12345",
          },
        },
      },
      false,
      false,
    );

    expect(view.mode).toBe("error");
    if (view.mode === "error") {
      expect(view.links[0]).toEqual({
        href: "https://github.com/organizations/acme/settings/installations/12345",
        label: "Manage GitHub App installation",
        external: true,
        primary: true,
      });
    }
  });

  it("pairs the install label with installationUrl when a non-missing error has no safe managementUrl", () => {
    const view = deriveGitHubVerifyView(
      makeState({
        managementUrl: "https://evil.example/settings/installations/12345",
        installationUrl: "https://github.com/apps/maya-reviews/installations/new",
        verification: {
          ready: false,
          checks: [
            {
              key: "repositories",
              label: "Enabled repositories",
              ok: false,
              code: "no_installation_repositories",
              detail: "Grant access on GitHub.",
            },
          ],
        },
      }),
      {
        id: "endpoint-1",
        setup: {
          webhookVerifiedAt: "2026-10-10T00:00:00Z",
          github: {
            installationUrl:
              "https://github.com/apps/maya-reviews/installations/new",
            managementUrl: null,
          },
        },
      },
      false,
      false,
    );

    expect(view.mode).toBe("error");
    if (view.mode === "error") {
      expect(view.links[0]).toEqual({
        href: "https://github.com/apps/maya-reviews/installations/new",
        label: "Install App on GitHub",
        external: true,
        primary: true,
      });
    }
  });

  it("omits external GitHub links when neither installationUrl nor managementUrl is safe", () => {
    const view = deriveGitHubVerifyView(
      makeState({
        installationUrl: "https://evil.example/apps/maya/installations/new",
        managementUrl: "https://evil.example/settings/installations/12345",
        verification: {
          ready: false,
          checks: [
            {
              key: "permissions",
              label: "Review installation permissions",
              ok: false,
              code: "installation_missing",
              detail: "Install the App on GitHub.",
            },
          ],
        },
      }),
      {
        id: "endpoint-1",
        setup: { webhookVerifiedAt: "2026-10-10T00:00:00Z", github: {} },
      },
      false,
      false,
    );

    expect(view.mode).toBe("error");
    if (view.mode === "error") {
      expect(view.links.some((link) => link.external)).toBe(false);
      expect(view.links).toEqual([
        {
          href: "/apps/chat/endpoint-1/settings",
          label: "Connection settings",
          external: false,
          primary: false,
        },
      ]);
    }
  });

  it("enters checking mode while retrying or refetching a failed verification state", () => {
    const state = makeState({
      verification: {
        ready: false,
        checks: [
          {
            key: "repositories",
            label: "Enabled repositories",
            ok: false,
            code: "repositories_sync_failed",
            detail: "Could not refresh repositories from GitHub right now.",
          },
        ],
      },
    });
    expect(deriveGitHubVerifyView(state, baseBot, true, false)).toEqual({
      mode: "checking",
      statusText: "Checking GitHub access…",
    });
    expect(deriveGitHubVerifyView(state, baseBot, false, true)).toEqual({
      mode: "checking",
      statusText: "Checking GitHub access…",
    });
  });

  it("polls only while waiting for install or webhook delivery and stops on failed checks", () => {
    expect(shouldPollGitHubVerify(undefined)).toBe(true);
    expect(
      shouldPollGitHubVerify({ endpointId: "endpoint-1", state: "install" }),
    ).toBe(true);
    expect(
      shouldPollGitHubVerify(
        makeState({
          verification: {
            ready: false,
            checks: [
              {
                key: "webhook",
                label: "Signed webhook delivery",
                ok: false,
                code: "webhook_pending",
                detail: "Waiting…",
              },
            ],
          },
        }),
      ),
    ).toBe(true);
    expect(
      shouldPollGitHubVerify(
        makeState({
          verification: {
            ready: false,
            checks: [
              {
                key: "repositories",
                label: "Enabled repositories",
                ok: false,
                code: "repositories_sync_failed",
                detail: "Could not refresh repositories.",
              },
            ],
          },
        }),
      ),
    ).toBe(false);
    expect(
      shouldPollGitHubVerify(
        makeState({
          verification: {
            ready: false,
            checks: [
              {
                key: "repositories",
                label: "Enabled repositories",
                ok: false,
                code: "no_installation_repositories",
                detail: "Grant access on GitHub.",
              },
            ],
          },
        }),
      ),
    ).toBe(false);
  });
});

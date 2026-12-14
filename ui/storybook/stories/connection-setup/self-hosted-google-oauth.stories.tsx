import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  appDefinitionForDeployment,
  getAppStoreDefinition,
} from "@paperclipai/shared";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate } from "@/lib/router";

const noop = () => {};

type GoogleSlug = "google-workspace-closed-beta" | "google-workspace" | "google-sheets" | "gmail";

function buildGalleryResponse(slug: GoogleSlug, cloudHosted: boolean) {
  const raw = getAppStoreDefinition(slug)!;
  const deployed = appDefinitionForDeployment(raw, { cloudHosted });
  return {
    apps: [
      {
        ...deployed,
        ownershipAvailability: {
          ...deployed.ownershipAvailability,
          platform_shared: cloudHosted && slug !== "google-workspace-closed-beta",
          customer: true,
        },
      },
    ],
    oauthCallbackUrl: "http://localhost:3101/api/tools/oauth/callback",
    capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
  };
}

function SelfHostedGoogleStory({
  slug,
  cloudHosted = false,
  progressStatus = "waiting",
  progressItems = [],
  progressSummary = null,
  hasOAuthClient = false,
}: {
  slug: GoogleSlug;
  cloudHosted?: boolean;
  progressStatus?: "waiting" | "in_progress" | "done" | "failed";
  progressItems?: Array<{ key: string; title: string; status: "pending" | "in_progress" | "done" | "failed"; detail: string | null }>;
  progressSummary?: string | null;
  hasOAuthClient?: boolean;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const previousHealth = queryClient.getQueryData(queryKeys.health);
    const previousExperimental = queryClient.getQueryData(queryKeys.instance.experimentalSettings);
    queryClient.setQueryData(
      queryKeys.health,
      cloudHosted
        ? { status: "ok", cloud: { managed: true } }
        : { status: "ok", cloud: null },
    );
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableGoogleWorkspaceConnector: true,
      enableGoogleWorkspaceSelfManagedConnector: true,
    });

    // Isolate each Storybook story from any handoff cached in sessionStorage or React Query by a previous story.
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = window.sessionStorage.key(i);
        if (key?.includes("agent-setup-handoff")) window.sessionStorage.removeItem(key);
      }
    } catch {
      // Ignore storage access errors in restricted frames.
    }
    queryClient.removeQueries({ queryKey: ["agent-setup-progress-handoff"] });
    queryClient.removeQueries({ queryKey: ["agent-setup-progress"] });

    const progressIdSuffix = {
      waiting: "0c1d2e3f4a5a",
      in_progress: "0c1d2e3f4a5b",
      done: "0c1d2e3f4a5c",
      failed: "0c1d2e3f4a5d",
    }[progressStatus];
    const progressId = `7d1f2a3b-4c5d-4e6f-8a9b-${progressIdSuffix}`;
    const nowIso = new Date().toISOString();
    const progressRecord = {
      id: progressId,
      companyId: "company-storybook",
      purpose: "google_oauth_connection",
      subjectId: slug,
      status: progressStatus,
      items: progressItems,
      summary: progressSummary,
      hasOAuthClient,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      );
      if (url.pathname.endsWith("/tools/gallery")) {
        return Response.json(buildGalleryResponse(slug, cloudHosted));
      }
      if (url.pathname.endsWith("/instance/settings/experimental")) {
        return Response.json({
          enableGoogleWorkspaceConnector: true,
          enableGoogleWorkspaceSelfManagedConnector: true,
        });
      }
      if (url.pathname.endsWith("/agent-setup-progress") && (init?.method ?? "GET").toUpperCase() === "POST") {
        const base = `https://acme.paperclip.app/api/agent-setup-progress/${progressId}`;
        return Response.json({
          progress: progressRecord,
          token: "pcsp_storybook",
          urls: {
            checklist: `${base}/checklist`,
            item: `${base}/items/{key}`,
            finish: `${base}/finish`,
            oauthClient: `${base}/oauth-client`,
          },
        }, { status: 201 });
      }
      if (url.pathname.endsWith(`/agent-setup-progress/${progressId}`)) {
        return Response.json(progressRecord);
      }
      if (url.pathname.endsWith(`/agent-setup-progress/${progressId}/oauth-client`)) {
        return Response.json({
          clientId: "1234567890-storybook.apps.googleusercontent.com",
          clientSecret: "GOCSPX-storybook-preview",
        });
      }
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname.startsWith("/api/") && !["GET", "HEAD"].includes(method.toUpperCase())) {
        return Response.json(
          { error: "Preview only: no Google authorization was started." },
          { status: 422 },
        );
      }
      return originalFetch(input, init);
    };

    navigate(`/apps/connect?source=${slug}`, { replace: true });
    setReady(true);

    return () => {
      window.fetch = originalFetch;
      queryClient.setQueryData(queryKeys.health, previousHealth);
      queryClient.setQueryData(queryKeys.instance.experimentalSettings, previousExperimental);
    };
  }, [slug, cloudHosted, progressStatus, progressItems, progressSummary, hasOAuthClient, navigate, queryClient]);

  return (
    <div className="mx-auto max-w-3xl p-6 text-foreground">
      {ready ? <ConnectionSetupFlow serviceSlug={slug} onCancel={noop} /> : null}
    </div>
  );
}

const meta = {
  id: "apps-connections-self-hosted-google-oauth",
  title: "Apps, channels, and extensions/Connection setup/Self-hosted Google OAuth",
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["connection-setup/credentials", "connection-setup/catalog"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production ConnectionSetupFlow for Google Workspace Paperclip Closed Beta (alpha notice, inline service toggles, dynamic agent setup prompt, Advanced manual OAuth fields) and official Google Workspace contrast.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const GoogleWorkspaceClosedBeta: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace-closed-beta" />,
};

export const GoogleWorkspaceClosedBetaAgentWorking: Story = {
  render: () => (
    <SelfHostedGoogleStory
      slug="google-workspace-closed-beta"
      progressStatus="in_progress"
      progressItems={[
        { key: "check-project", title: "Check Google Cloud account and project", status: "done", detail: "Using project acme-paperclip-prod." },
        { key: "enable-apis", title: "Enable required Google Cloud and MCP APIs", status: "done", detail: "Enabled Gmail, Drive, Docs, Sheets, Slides, and Calendar APIs." },
        { key: "consent-screen", title: "Configure OAuth consent screen and scopes", status: "in_progress", detail: "Adding requested Workspace scopes." },
        { key: "create-client", title: "Create Web OAuth 2.0 client", status: "pending", detail: null },
        { key: "send-credentials", title: "Send OAuth client to Paperclip", status: "pending", detail: null },
      ]}
    />
  ),
};

export const GoogleWorkspaceClosedBetaAgentReady: Story = {
  render: () => (
    <SelfHostedGoogleStory
      slug="google-workspace-closed-beta"
      progressStatus="done"
      hasOAuthClient
      progressSummary="Google OAuth client configured in Paperclip. Ready to sign in."
      progressItems={[
        { key: "check-project", title: "Check Google Cloud account and project", status: "done", detail: "Using project acme-paperclip-prod." },
        { key: "enable-apis", title: "Enable required Google Cloud and MCP APIs", status: "done", detail: "All required APIs enabled." },
        { key: "consent-screen", title: "Configure OAuth consent screen and scopes", status: "done", detail: "Consent screen configured." },
        { key: "create-client", title: "Create Web OAuth 2.0 client", status: "done", detail: "Registered Paperclip callback URL." },
        { key: "send-credentials", title: "Send OAuth client to Paperclip", status: "done", detail: "Sent Client ID and Client secret." },
      ]}
    />
  ),
};

export const GoogleWorkspaceClosedBetaCloud: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace-closed-beta" cloudHosted />,
};

export const GoogleWorkspaceClosedBetaAdvancedOpen: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace-closed-beta" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const advancedButton = await canvas.findByRole("button", { name: /^Advanced$/i });
    await userEvent.click(advancedButton);
    await waitFor(() => {
      expect(canvas.getByLabelText("Client ID")).toBeVisible();
    });
  },
};

export const GoogleWorkspaceSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace" />,
};

export const GoogleWorkspaceOfficialManaged: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace" cloudHosted />,
};

export const GoogleSheetsSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="google-sheets" />,
};

export const GmailSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="gmail" />,
};

export const Light: Story = {
  ...GoogleWorkspaceClosedBeta,
  globals: { theme: "light" },
};

export const Mobile: Story = {
  ...GoogleWorkspaceClosedBeta,
  globals: { viewport: { value: "mobile", isRotated: false } },
};

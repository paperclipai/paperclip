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
}: {
  slug: GoogleSlug;
  cloudHosted?: boolean;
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
  }, [slug, cloudHosted, navigate, queryClient]);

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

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

type GoogleSlug = "google-sheets" | "gmail" | "google-workspace";

function buildGalleryResponse(slug: GoogleSlug, cloudHosted: boolean) {
  const raw = getAppStoreDefinition(slug)!;
  const deployed = appDefinitionForDeployment(raw, { cloudHosted });
  return {
    apps: [
      {
        ...deployed,
        ownershipAvailability: {
          ...deployed.ownershipAvailability,
          platform_shared: cloudHosted,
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
    queryClient.setQueryData(
      queryKeys.health,
      cloudHosted
        ? { status: "ok", cloud: { managed: true } }
        : { status: "ok", cloud: null },
    );

    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      );
      if (url.pathname.endsWith("/tools/gallery")) {
        return Response.json(buildGalleryResponse(slug, cloudHosted));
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
        "Production ConnectionSetupFlow for self-hosted Google connectors using the agent-first setup prompt with manual OAuth client fields tucked under Advanced, plus a Paperclip Cloud managed contrast.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const GoogleSheetsSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="google-sheets" />,
};

export const GoogleSheetsAdvancedOpen: Story = {
  render: () => <SelfHostedGoogleStory slug="google-sheets" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const advancedButton = await canvas.findByRole("button", { name: /^Advanced$/i });
    await userEvent.click(advancedButton);
    await waitFor(() => {
      expect(canvas.getByLabelText("Client ID")).toBeVisible();
    });
  },
};

export const GmailSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="gmail" />,
};

export const GoogleWorkspaceSelfHosted: Story = {
  render: () => <SelfHostedGoogleStory slug="google-workspace" />,
};

export const GoogleSheetsCloudManaged: Story = {
  render: () => <SelfHostedGoogleStory slug="google-sheets" cloudHosted />,
};

export const Light: Story = {
  ...GoogleSheetsSelfHosted,
  globals: { theme: "light" },
};

export const Mobile: Story = {
  ...GoogleSheetsSelfHosted,
  globals: { viewport: { value: "mobile", isRotated: false } },
};

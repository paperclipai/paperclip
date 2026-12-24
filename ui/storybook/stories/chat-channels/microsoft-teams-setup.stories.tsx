import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLayoutEffect, useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { defaultMicrosoftTeamsAppConfiguration } from "@paperclipai/shared";
import type { ChatEndpoint, ChatEndpointResource, ChatIdentityLink } from "@/api/chatEndpoints";
import { ChatSetupSidebar } from "@/components/chat/ChatSetupNavigation";
import { ChatSetupSidebarProvider } from "@/context/ChatSetupSidebarContext";
import { ChatEndpointDetail } from "@/pages/apps/chat/ChatEndpointDetail";
import { ChatEndpointSetup } from "@/pages/apps/chat/ChatEndpointSetup";
import { Route, Routes } from "@/lib/router";
import { storybookAgents } from "../../fixtures/paperclipData";

type MicrosoftTeamsStoryScenario =
  | "choose_agent"
  | "credentials"
  | "credentials_missing_https"
  | "package_install"
  | "identity_waiting"
  | "identity_candidate"
  | "identity_linked"
  | "try_listening"
  | "try_received"
  | "detail_settings"
  | "detail_access";

function MicrosoftTeamsStoryFixture({
  scenario,
}: {
  scenario: MicrosoftTeamsStoryScenario;
}) {
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const originalFetch = window.fetch;
    const packageStorageKey = "paperclip:teams-package-done:company-storybook:teams-story";
    if (
      scenario === "identity_waiting" ||
      scenario === "identity_candidate" ||
      scenario === "identity_linked" ||
      scenario === "try_listening" ||
      scenario === "try_received"
    ) {
      window.localStorage.setItem(packageStorageKey, "1");
    } else {
      window.localStorage.removeItem(packageStorageKey);
    }

    const agent = { ...storybookAgents[0], name: "Maya" };
    const agents = [agent, { ...storybookAgents[1], name: "Release Coordinator" }];
    const clientId = "11111111-2222-4333-8444-555555555555";
    const tenantId = "22222222-3333-4444-8555-666666666666";

    const isPostCredentials = ![
      "choose_agent",
      "credentials",
      "credentials_missing_https",
    ].includes(scenario);
    const isComplete =
      scenario === "detail_settings" || scenario === "detail_access";
    const webhookVerified =
      scenario === "identity_candidate" ||
      scenario === "identity_linked" ||
      scenario === "try_listening" ||
      scenario === "try_received" ||
      isComplete;
    let identityLinked =
      scenario === "identity_linked" ||
      scenario === "try_listening" ||
      scenario === "try_received" ||
      isComplete;

    const endpoint: ChatEndpoint = {
      id: "teams-story",
      companyId: "company-storybook",
      provider: "microsoft-teams",
      status: isComplete ? "active" : isPostCredentials ? "verifying" : "draft",
      assignedAgentId: agent.id,
      assignedAgentName: agent.name,
      providerAccountId: isPostCredentials ? tenantId : null,
      providerAccountLabel: isPostCredentials ? "Acme Commercial M365" : null,
      botExternalId: isPostCredentials ? clientId : null,
      botLabel: agent.name,
      allowDirectMessages: true,
      allowGroupChats: false,
      allowUnlinkedPeople: false,
      communicationInstructions:
        "Open with the direct answer, use compact bullets, and link created Paperclip tasks.",
      setup: {
        step: isComplete
          ? "complete"
          : isPostCredentials
            ? "test"
            : "provider_setup",
        testStartedAt: isPostCredentials ? "2026-12-01T00:00:00.000Z" : null,
        webhookVerifiedAt: webhookVerified ? "2026-12-01T00:02:00.000Z" : null,
        teamsApp: defaultMicrosoftTeamsAppConfiguration(agent.name),
        providerUrl: "https://teams.microsoft.com/",
        authorizationUrl: "https://dev.teams.microsoft.com/apps",
        messagingEndpoint:
          scenario === "credentials_missing_https"
            ? null
            : "https://paperclip.acme.example/api/chat-webhooks/teams-story/microsoft-teams",
      },
    };

    const resources: ChatEndpointResource[] = [
      {
        id: "res-general",
        type: "channel",
        providerResourceId: "19:general@thread.tacv2",
        label: "Product / General",
        detail: "Standard channel",
        availability: "available",
        enabled: true,
      },
      {
        id: "res-incidents",
        type: "channel",
        providerResourceId: "19:incidents@thread.tacv2",
        label: "Product / Incidents",
        detail: "Standard channel",
        availability: "available",
        enabled: false,
      },
    ];

    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        window.location.origin,
      );
      const path = url.pathname;

      if (path === "/api/health") {
        return Response.json({ status: "ok", deploymentMode: "local_trusted" });
      }
      if (path === "/api/companies/company-storybook/agents") {
        return Response.json(agents);
      }
      if (path === `/api/agents/${agent.id}`) {
        return Response.json(agent);
      }
      if (path === "/api/companies/company-storybook/chat-endpoints") {
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/teams-story") {
        if (init?.method === "PATCH") {
          const patch = JSON.parse(String(init.body ?? "{}"));
          if (patch.teamsApp) endpoint.setup!.teamsApp = patch.teamsApp;
          if (typeof patch.communicationInstructions === "string") {
            endpoint.communicationInstructions = patch.communicationInstructions;
          }
          if (typeof patch.allowDirectMessages === "boolean") {
            endpoint.allowDirectMessages = patch.allowDirectMessages;
          }
          if (typeof patch.allowGroupChats === "boolean") {
            endpoint.allowGroupChats = patch.allowGroupChats;
          }
          if (typeof patch.allowUnlinkedPeople === "boolean") {
            endpoint.allowUnlinkedPeople = patch.allowUnlinkedPeople;
          }
        }
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/teams-story/setup") {
        endpoint.status = "verifying";
        endpoint.providerAccountId = tenantId;
        endpoint.botExternalId = clientId;
        endpoint.setup!.step = "test";
        endpoint.setup!.testStartedAt = "2026-12-01T00:00:00.000Z";
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/teams-story/microsoft-teams/app-package") {
        return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="maya-teams-app.zip"',
          },
        });
      }
      if (path === "/api/chat-endpoints/teams-story/principals") {
        const principals: ChatIdentityLink[] =
          scenario === "identity_waiting"
            ? []
            : [
                {
                  id: "link-teams-operator",
                  principalId: "principal-teams-operator",
                  externalLabel: "Alex Rivera",
                  externalDetail: "alex.rivera@acme.example",
                  lastConnectAt: "2026-12-01T00:03:00.000Z",
                  paperclipUserId: identityLinked ? "local-board" : null,
                  paperclipUserLabel: identityLinked ? "Alex Rivera" : null,
                  status: identityLinked ? "linked" : "pending",
                },
              ];
        return Response.json(principals);
      }
      if (path.endsWith("/principal-teams-operator/link-intent")) {
        return Response.json({
          confirmationUrl:
            "https://paperclip.acme.example/chat-identity/confirm?token=teams-story-fixture-token-0123456789abcdef",
        });
      }
      if (path === "/api/chat-identity-links/confirm") {
        identityLinked = true;
        endpoint.setup!.webhookVerifiedAt = "2026-12-01T00:03:00.000Z";
        return Response.json({ ok: true, endpointId: endpoint.id });
      }
      if (path === "/api/chat-endpoints/teams-story/test-status") {
        return Response.json({
          messageReceivedAt:
            scenario === "try_received" ? "2026-12-01T00:05:00.000Z" : null,
        });
      }
      if (path === "/api/chat-endpoints/teams-story/finish") {
        endpoint.status = "active";
        endpoint.setup!.step = "complete";
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/teams-story/resources") {
        return Response.json({ resources });
      }
      if (path.endsWith("/projects") || path.endsWith("/workspaces")) {
        return Response.json([]);
      }
      return originalFetch(input, init);
    };

    setReady(true);
    return () => {
      window.fetch = originalFetch;
      window.localStorage.removeItem(packageStorageKey);
    };
  }, [scenario]);

  if (!ready) return null;

  if (scenario === "detail_settings" || scenario === "detail_access") {
    return (
      <div className="p-6">
        <Routes>
          <Route
            path="/:companyPrefix/apps/chat/:endpointId/:tab"
            element={<ChatEndpointDetail />}
          />
        </Routes>
      </div>
    );
  }

  return (
    <div className="p-6">
      <ChatSetupSidebarProvider>
        <div className="flex flex-col gap-8 md:flex-row">
          <aside className="w-56 shrink-0">
            <ChatSetupSidebar />
          </aside>
          <main className="min-w-0 flex-1">
            <ChatEndpointSetup />
          </main>
        </div>
      </ChatSetupSidebarProvider>
    </div>
  );
}

const connectStart = "/PAP/apps/chat/connect?provider=microsoft-teams&purpose=chat";

const meta = {
  id: "connections-microsoft-teams-setup",
  title:
    "Apps, channels, and extensions/External chat and email/Connections/Microsoft Teams/Guided Setup & Management",
  component: MicrosoftTeamsStoryFixture,
  args: {
    scenario: "credentials",
  },
  parameters: {
    layout: "fullscreen",
    initialEntries: [`${connectStart}&resume=teams-story`],
    docs: {
      description: {
        component:
          "Microsoft Teams 5-step guided setup (Entra & Azure Bot credentials, downloadable .zip app package with generated agent icons, /connect identity linking, and optional message test) plus ongoing connection management.",
      },
    },
    paperclip: {
      capabilities: [
        "chat-channels/providers",
        "chat-channels/identity",
        "connection-setup/channel-setup",
      ],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
    },
  },
  render: (args) => (
    <MicrosoftTeamsStoryFixture key={args.scenario} {...args} />
  ),
} satisfies Meta<typeof MicrosoftTeamsStoryFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Step1ChooseAgent: Story = {
  name: "01 · Choose agent",
  args: { scenario: "choose_agent" },
  parameters: { initialEntries: [connectStart] },
};

export const Step2Credentials: Story = {
  name: "02 · Entra & Azure Bot credentials",
  args: { scenario: "credentials" },
};

export const Step2MissingHttpsAlert: Story = {
  name: "02b · Credentials · Missing HTTPS endpoint alert",
  args: { scenario: "credentials_missing_https" },
};

export const Step2SecretIdMixupError: Story = {
  name: "02c · Credentials · Secret ID vs Value mix-up",
  args: { scenario: "credentials" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const clientInput = await canvas.findByLabelText("Application / Client ID");
    const tenantInput = await canvas.findByLabelText("Directory / Tenant ID");
    const secretInput = await canvas.findByLabelText("Client secret value");
    await userEvent.type(clientInput, "11111111-2222-4333-8444-555555555555");
    await userEvent.type(tenantInput, "11111111-2222-4333-8444-555555555555");
    await userEvent.type(secretInput, "99999999-8888-4777-8666-555555555555");
    await expect(
      await canvas.findByText(/Microsoft Entra Secret ID/i),
    ).toBeVisible();
  },
};

export const Step3InstallPackage: Story = {
  name: "03 · Install Teams app (.zip)",
  args: { scenario: "package_install" },
};

export const Step3ManifestModal: Story = {
  name: "03b · Install Teams app · View manifest.json modal",
  args: { scenario: "package_install" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: /View manifest\.json/i }),
    );
    await expect(
      await within(document.body).findByRole("dialog"),
    ).toBeVisible();
  },
};

export const Step4IdentityCandidate: Story = {
  name: "04 · Connect your Teams account · Discovered candidate",
  args: { scenario: "identity_candidate" },
};

export const Step4IdentityLinked: Story = {
  name: "04b · Connect your Teams account · Linked",
  args: { scenario: "identity_candidate" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", {
        name: /Link Alex Rivera to my Paperclip account/i,
      }),
    );
    await expect(await canvas.findByText("Linked to you")).toBeVisible();
  },
};

export const Step5TryItReceived: Story = {
  name: "05 · Try it · Message received",
  args: { scenario: "try_received" },
};

export const ManagementSettings: Story = {
  name: "06 · Management · Allowed Channels & Teams app package",
  args: { scenario: "detail_settings" },
  parameters: {
    initialEntries: ["/PAP/apps/chat/teams-story/settings"],
  },
};

export const ManagementAccessInvite: Story = {
  name: "07 · Management · Access & Invite people",
  args: { scenario: "detail_access" },
  parameters: {
    initialEntries: ["/PAP/apps/chat/teams-story/access"],
  },
};

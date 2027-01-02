import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLayoutEffect, useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import type {
  ChatEndpoint,
  ChatEndpointResource,
  ChatIdentityLink,
} from "@/api/chatEndpoints";
import { ChatSetupSidebar } from "@/components/chat/ChatSetupNavigation";
import { ChatSetupSidebarProvider } from "@/context/ChatSetupSidebarContext";
import { ChatEndpointDetail } from "@/pages/apps/chat/ChatEndpointDetail";
import { ChatEndpointSetup } from "@/pages/apps/chat/ChatEndpointSetup";
import { Route, Routes } from "@/lib/router";
import { storybookAgents } from "../../fixtures/paperclipData";

type DiscordStoryScenario =
  | "choose_agent"
  | "credentials"
  | "identity_waiting"
  | "identity_candidate"
  | "identity_linked"
  | "channels"
  | "try_listening"
  | "try_received"
  | "detail_settings"
  | "detail_access";

function DiscordStoryFixture({
  scenario,
}: {
  scenario: DiscordStoryScenario;
}) {
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const originalFetch = window.fetch;
    const agent = { ...storybookAgents[0], name: "Nova" };
    const agents = [agent, { ...storybookAgents[1], name: "Release Bot" }];
    const applicationId = "123456789012345678";
    const guildId = "987654321098765432";

    const isPostCredentials = !["choose_agent", "credentials"].includes(
      scenario,
    );
    const isComplete =
      scenario === "detail_settings" || scenario === "detail_access";
    let identityLinked =
      scenario === "identity_linked" ||
      scenario === "channels" ||
      scenario === "try_listening" ||
      scenario === "try_received" ||
      isComplete;

    const endpoint: ChatEndpoint = {
      id: "discord-story",
      companyId: "company-storybook",
      provider: "discord",
      status: isComplete ? "active" : isPostCredentials ? "verifying" : "draft",
      assignedAgentId: agent.id,
      assignedAgentName: agent.name,
      providerAccountId: isPostCredentials ? guildId : null,
      providerAccountLabel: isPostCredentials ? "Paperclip HQ" : null,
      botExternalId: isPostCredentials ? applicationId : null,
      botUsername: isPostCredentials ? "nova_bot" : null,
      botLabel: agent.name,
      allowDirectMessages: true,
      requireAtMention: true,
      allowGroupChats: true,
      allowUnlinkedPeople: false,
      communicationInstructions:
        "Lead with the answer and keep Discord messages concise.",
      setup: {
        step: isComplete
          ? "complete"
          : isPostCredentials
            ? "test"
            : "provider_setup",
        testStartedAt: isPostCredentials ? "2026-12-01T00:00:00.000Z" : null,
        botTokenConfigured: isPostCredentials,
        avatarSyncedAt: isPostCredentials ? "2026-12-01T00:01:00.000Z" : null,
        authorizationUrl: "https://discord.com/developers/applications",
        providerUrl: `https://discord.com/channels/${guildId}`,
      },
    };

    const resources: ChatEndpointResource[] = [
      {
        id: "res-general",
        type: "channel",
        providerResourceId: "111111111111111111",
        label: "#general",
        availability: "available",
        enabled: isComplete,
      },
      {
        id: "res-eng",
        type: "channel",
        providerResourceId: "222222222222222222",
        label: "#engineering",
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
      if (path === "/api/companies/company-storybook/agent-setup-progress") {
        return Response.json(
          {
            token: "pcsp_storybook_discord_token",
            progress: {
              id: "discord-progress-story",
              companyId: "company-storybook",
              purpose: "discord_bot_connection",
              subjectId: "discord-story",
              status: "waiting",
              items: [],
              summary: null,
              hasDiscordBot: false,
              expiresAt: "2099-01-01T00:00:00.000Z",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            urls: {
              checklist: `${window.location.origin}/api/agent-setup-progress/discord-progress-story/checklist`,
              item: `${window.location.origin}/api/agent-setup-progress/discord-progress-story/items/{key}`,
              finish: `${window.location.origin}/api/agent-setup-progress/discord-progress-story/finish`,
              discordBot: `${window.location.origin}/api/agent-setup-progress/discord-progress-story/discord-bot`,
            },
          },
          { status: 201 },
        );
      }
      if (path === "/api/agent-setup-progress/discord-progress-story") {
        return Response.json({
          id: "discord-progress-story",
          companyId: "company-storybook",
          purpose: "discord_bot_connection",
          subjectId: "discord-story",
          status: "waiting",
          items: [],
          summary: null,
          hasDiscordBot: false,
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });
      }
      if (path === `/api/agents/${agent.id}`) {
        return Response.json(agent);
      }
      if (path === "/api/companies/company-storybook/chat-endpoints") {
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/discord-story") {
        if (init?.method === "PATCH") {
          const patch = JSON.parse(String(init.body ?? "{}"));
          if (typeof patch.communicationInstructions === "string") {
            endpoint.communicationInstructions = patch.communicationInstructions;
          }
          if (typeof patch.allowDirectMessages === "boolean") {
            endpoint.allowDirectMessages = patch.allowDirectMessages;
          }
          if (typeof patch.requireAtMention === "boolean") {
            endpoint.requireAtMention = patch.requireAtMention;
          }
          if (typeof patch.allowUnlinkedPeople === "boolean") {
            endpoint.allowUnlinkedPeople = patch.allowUnlinkedPeople;
          }
        }
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/discord-story/discord/avatar") {
        endpoint.setup!.avatarSyncedAt = new Date().toISOString();
        return Response.json(endpoint);
      }
      if (path === "/api/chat-endpoints/discord-story/resources") {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body ?? "{}"));
          for (const update of body.resources ?? []) {
            const match = resources.find((item) => item.id === update.id);
            if (match && typeof update.enabled === "boolean") {
              match.enabled = update.enabled;
            }
          }
        }
        return Response.json(resources);
      }
      if (path === "/api/chat-endpoints/discord-story/principals") {
        const principals: ChatIdentityLink[] =
          scenario === "identity_waiting"
            ? []
            : [
                {
                  id: "link-1",
                  principalId: "principal-1",
                  externalLabel: "Alex Rivera",
                  externalDetail: "@alexr",
                  paperclipUserId: identityLinked ? "local-board" : null,
                  paperclipUserLabel: identityLinked ? "Local Board" : null,
                  status: identityLinked ? "linked" : "pending",
                  lastConnectAt: "2026-12-01T00:05:00.000Z",
                },
              ];
        return Response.json(principals);
      }
      if (
        path ===
        "/api/chat-endpoints/discord-story/principals/principal-1/link-intent"
      ) {
        return Response.json({
          confirmationUrl: `${window.location.origin}/chat-identity/confirm?token=${"d".repeat(40)}`,
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      }
      if (path === "/api/chat-identity-links/confirm") {
        identityLinked = true;
        return Response.json({ ok: true, endpointId: "discord-story" });
      }
      if (path === "/api/chat-endpoints/discord-story/test-status") {
        return Response.json({
          messageReceivedAt:
            scenario === "try_received" ? "2026-12-01T00:06:00.000Z" : null,
        });
      }
      if (path === "/api/chat-endpoints/discord-story/finish") {
        endpoint.status = "active";
        endpoint.setup!.step = "complete";
        return Response.json(endpoint);
      }
      return originalFetch(input, init);
    };

    setReady(true);
    return () => {
      window.fetch = originalFetch;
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
          <Route path="*" element={<ChatEndpointDetail />} />
        </Routes>
      </div>
    );
  }

  return (
    <ChatSetupSidebarProvider>
      <div className="flex min-h-[680px] gap-8 p-6">
        <aside className="w-56 shrink-0 border-r border-border pr-6">
          <ChatSetupSidebar />
        </aside>
        <main className="min-w-0 flex-1">
          <ChatEndpointSetup />
        </main>
      </div>
    </ChatSetupSidebarProvider>
  );
}

const meta = {
  id: "connections-discord-setup",
  title:
    "Apps, channels, and extensions/External chat and email/Connections/Discord/Guided Setup & Management",
  component: DiscordStoryFixture,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Discord 5-step guided setup (choose agent, create & install bot with local credential validation, /paperclip connect identity linking, allowed channels checklist, and optional message test) plus ongoing connection management.",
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
} satisfies Meta<typeof DiscordStoryFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Step1ChooseAgent: Story = {
  args: { scenario: "choose_agent" },
  parameters: {
    initialEntries: ["/PAP/apps/chat/connect?provider=discord&purpose=chat"],
  },
};

export const Step2CreateAndInstallBot: Story = {
  args: { scenario: "credentials" },
  parameters: {
    initialEntries: [
      "/PAP/apps/chat/connect?provider=discord&purpose=chat&resume=discord-story",
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Copy prompt" }),
    ).toBeInTheDocument();
  },
};

export const Step2ManualAdvancedSetup: Story = {
  args: { scenario: "credentials" },
  parameters: {
    initialEntries: [
      "/PAP/apps/chat/connect?provider=discord&purpose=chat&resume=discord-story",
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Copy prompt" }),
    ).toBeInTheDocument();
    const advancedToggle = await canvas.findByTestId("discord-advanced-toggle");
    await userEvent.click(advancedToggle);
    const tokenInput = await canvas.findByLabelText("Bot token");
    await userEvent.type(tokenInput, "0123456789abcdef".repeat(4));
    await expect(
      await canvas.findByText(/64-character Public Key/i),
    ).toBeInTheDocument();
  },
};

export const Step3ConnectAccountPending: Story = {
  args: { scenario: "identity_candidate" },
  parameters: {
    initialEntries: [
      "/PAP/apps/chat/connect?provider=discord&purpose=chat&resume=discord-story",
    ],
  },
};

export const Step4AllowedChannels: Story = {
  args: { scenario: "channels" },
  parameters: {
    initialEntries: [
      "/PAP/apps/chat/connect?provider=discord&purpose=chat&resume=discord-story",
    ],
  },
};

export const Step5TryItReceived: Story = {
  args: { scenario: "try_received" },
  parameters: {
    initialEntries: [
      "/PAP/apps/chat/connect?provider=discord&purpose=chat&resume=discord-story",
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const continueButton = await canvas.findByRole("button", {
      name: "Continue",
    });
    await userEvent.click(continueButton);
    await expect(
      await canvas.findByText(/Message received from your Discord account/i),
    ).toBeInTheDocument();
  },
};

export const DetailSettings: Story = {
  args: { scenario: "detail_settings" },
  parameters: {
    initialEntries: ["/PAP/apps/chat/discord-story/settings"],
  },
};

export const DetailAccess: Story = {
  args: { scenario: "detail_access" },
  parameters: {
    initialEntries: ["/PAP/apps/chat/discord-story/access"],
  },
};

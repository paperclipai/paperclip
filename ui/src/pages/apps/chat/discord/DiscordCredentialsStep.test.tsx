// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSetupProgress, AgentSetupProgressHandoff } from "@paperclipai/shared";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import type { AgentSetupProgressClient } from "@/components/AgentSetupProgress";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  buildDiscordBotAgentSetupPrompt,
  DISCORD_BOT_AGENT_SETUP_STEPS,
  DiscordCredentialsStep,
} from "./DiscordCredentialsStep";
import { DISCORD_BOT_PERMISSIONS } from "./setup-state";

function makeEndpoint(overrides: Partial<ChatEndpoint> = {}): ChatEndpoint {
  return {
    id: "ep-discord-1",
    companyId: "co-1",
    provider: "discord",
    status: "draft",
    assignedAgentId: "agent-1",
    assignedAgentName: "Maya",
    allowDirectMessages: true,
    requireAtMention: true,
    allowGroupChats: true,
    allowUnlinkedPeople: false,
    setup: {
      step: "provider_setup",
    },
    ...overrides,
  };
}

function makeHandoff(
  progressOverrides: Partial<AgentSetupProgress> = {},
): AgentSetupProgressHandoff {
  return {
    token: "pcsp_discord_token_123",
    progress: {
      id: "prog-discord-1",
      companyId: "co-1",
      purpose: "discord_bot_connection",
      subjectId: "ep-discord-1",
      status: "waiting",
      items: [],
      summary: null,
      hasDiscordBot: false,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
      ...progressOverrides,
    },
    urls: {
      checklist:
        "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/checklist",
      item: "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/items/{key}",
      finish:
        "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/finish",
      discordBot:
        "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/discord-bot",
    },
  };
}

describe("buildDiscordBotAgentSetupPrompt", () => {
  it("includes instance URL, resume URL, least-privilege permissions, Message Content Intent, and anti-CAPTCHA/secret rules", () => {
    const prompt = buildDiscordBotAgentSetupPrompt({
      instanceUrl: "http://127.0.0.1:3100",
      resumeUrl:
        "http://127.0.0.1:3100/DIS/apps/chat/connect?provider=discord&purpose=chat&resume=ep-discord-1",
      agentName: "Maya",
      guildId: "987654321098765432",
    });

    expect(prompt).toContain("Paperclip instance URL: http://127.0.0.1:3100");
    expect(prompt).toContain(
      "Paperclip Discord setup URL: http://127.0.0.1:3100/DIS/apps/chat/connect?provider=discord&purpose=chat&resume=ep-discord-1",
    );
    expect(prompt).toContain('Paperclip agent "Maya"');
    expect(prompt).toContain("Target Discord Server ID: 987654321098765432");
    expect(prompt).toContain("Message Content Intent");
    expect(prompt).toContain(`permissions=${DISCORD_BOT_PERMISSIONS}&scope=bot`);
    expect(prompt).toContain("never try to click, solve, or bypass a CAPTCHA");
    expect(prompt).toContain(
      "never print, echo, log, save to disk, or screenshot the Discord Bot Token",
    );
    expect(prompt).toContain("/paperclip connect");
  });

  it("embeds the live /discord-bot encrypted handoff URL and checklist keys when a handoff is provided", () => {
    const prompt = buildDiscordBotAgentSetupPrompt({
      instanceUrl: "https://acme.paperclip.app",
      agentName: "Maya",
      handoff: makeHandoff(),
    });

    expect(prompt).toContain(
      "http://127.0.0.1:3100/api/agent-setup-progress/prog-discord-1/discord-bot",
    );
    expect(prompt).toContain("Authorization: Bearer pcsp_discord_token_123");
    for (const step of DISCORD_BOT_AGENT_SETUP_STEPS) {
      expect(prompt).toContain(step.key);
    }
  });
});

describe("DiscordCredentialsStep", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  function Harness({
    repairing = false,
    setupError = null,
    progressClient,
    onSubmit = () => {},
  }: {
    repairing?: boolean;
    setupError?: string | null;
    progressClient: AgentSetupProgressClient;
    onSubmit?: () => void;
  }) {
    const [applicationId, setApplicationId] = useState("");
    const [botToken, setBotToken] = useState("");
    const [guildId, setGuildId] = useState("");
    const [queryClient] = useState(
      () =>
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        }),
    );

    return (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <DiscordCredentialsStep
            endpoint={makeEndpoint()}
            agentName="Maya"
            repairing={repairing}
            applicationId={applicationId}
            botToken={botToken}
            guildId={guildId}
            setupError={setupError}
            submitting={false}
            instanceUrl="http://127.0.0.1:3100"
            resumeUrl="http://127.0.0.1:3100/DIS/apps/chat/connect?provider=discord&purpose=chat&resume=ep-discord-1"
            progressClient={progressClient}
            progressAccountId="local-board"
            onApplicationIdChange={setApplicationId}
            onBotTokenChange={setBotToken}
            onGuildIdChange={setGuildId}
            onSubmit={onSubmit}
            onContinueWithSaved={() => {}}
            onSaveExit={() => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>
    );
  }

  it("leads with Copy prompt by default and hides manual fields behind Advanced until expanded", async () => {
    const handoff = makeHandoff();
    const client: AgentSetupProgressClient = {
      create: vi.fn().mockResolvedValue(handoff),
      get: vi.fn().mockResolvedValue(handoff.progress),
    };

    await act(async () => {
      root.render(<Harness progressClient={client} />);
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('button[aria-label="Copy prompt"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="agent-setup-progress"]'),
      ).not.toBeNull();
    });

    // Manual fields start collapsed behind Advanced.
    expect(container.querySelector("#discord-application-id")).toBeNull();
    expect(container.querySelector("#discord-bot-token")).toBeNull();
    expect(container.querySelector("#discord-server-id")).toBeNull();

    const advancedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="discord-advanced-toggle"]',
    );
    expect(advancedToggle).not.toBeNull();

    await act(async () => {
      advancedToggle!.click();
    });

    expect(container.querySelector("#discord-application-id")).not.toBeNull();
    expect(container.querySelector("#discord-bot-token")).not.toBeNull();
    expect(container.querySelector("#discord-server-id")).not.toBeNull();
  });

  it("auto-opens Advanced on reconnect or connection error", async () => {
    const handoff = makeHandoff();
    const client: AgentSetupProgressClient = {
      create: vi.fn().mockResolvedValue(handoff),
      get: vi.fn().mockResolvedValue(handoff.progress),
    };

    await act(async () => {
      root.render(
        <Harness
          repairing
          setupError="Discord rejected the bot token."
          progressClient={client}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Connection failed");
    expect(container.querySelector("#discord-bot-token")).not.toBeNull();
  });

  it("populates credentials automatically and enables Connect bot when the desktop agent submits them", async () => {
    const validToken = [
      "syntheticBotTokenPartOne12",
      "part2x",
      "syntheticBotTokenSignature12345",
    ].join(".");
    const handoff = makeHandoff({
      status: "done",
      hasDiscordBot: true,
      updatedAt: "2026-12-30T00:05:00.000Z",
    });
    const onSubmit = vi.fn();
    const client: AgentSetupProgressClient = {
      create: vi.fn().mockResolvedValue(handoff),
      get: vi.fn().mockResolvedValue(handoff.progress),
      getDiscordBot: vi.fn().mockResolvedValue({
        applicationId: "123456789012345678",
        guildId: "987654321098765432",
        botToken: validToken,
      }),
    };

    await act(async () => {
      root.render(<Harness progressClient={client} onSubmit={onSubmit} />);
    });

    const readyBanner = await vi.waitFor(() => {
      const banner = container.querySelector(
        '[data-testid="agent-discord-bot-ready"]',
      );
      expect(banner).not.toBeNull();
      return banner!;
    });
    expect(readyBanner.textContent).toContain("123456789012345678");
    expect(readyBanner.textContent).toContain("987654321098765432");
    expect(container.textContent).not.toContain(validToken);

    const connectButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent?.trim() === "Connect bot");
    expect(connectButton).toBeDefined();
    expect(connectButton!.disabled).toBe(false);

    await act(async () => {
      connectButton!.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

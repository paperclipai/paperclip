// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSetupProgress,
  AgentSetupProgressHandoff,
} from "@paperclipai/shared";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import type { AgentSetupProgressClient } from "@/components/AgentSetupProgress";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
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
      instanceUrl: "http://127.0.0.1:3100/ignored-path?evil=inject#fragment",
      companyPrefix: "DIS",
      endpointId: "ep-discord-1",
      agentName: "Maya\n\"Injected\" `cmd`",
      guildId: "987654321098765432",
    });

    expect(prompt).toContain("Paperclip instance URL: http://127.0.0.1:3100");
    expect(prompt).toContain(
      "Paperclip Discord setup URL: http://127.0.0.1:3100/DIS/apps/chat/connect?provider=discord&purpose=chat&resume=ep-discord-1",
    );
    expect(prompt).not.toContain("evil=inject");
    expect(prompt).not.toContain("#fragment");
    expect(prompt).toContain('Paperclip agent "Maya Injected cmd"');
    expect(prompt).toContain("Target Discord Server ID: 987654321098765432");
    expect(prompt).toContain("Message Content Intent");
    expect(prompt).toContain(`permissions=${DISCORD_BOT_PERMISSIONS}&scope=bot`);
    expect(prompt).toContain("never try to click, solve, or bypass a CAPTCHA");
    expect(prompt).toContain(
      "never print, echo, log, save to disk, or screenshot the Discord Bot Token",
    );
    expect(prompt).toContain("/paperclip connect");
    expect(prompt).toContain("click 'New Application'");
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

  it("directs reconnect prompts to the bound Discord Application ID instead of creating a new application", () => {
    const prompt = buildDiscordBotAgentSetupPrompt({
      instanceUrl: "https://acme.paperclip.app",
      agentName: "Maya",
      repairing: true,
      boundApplicationId: "123456789012345678",
      guildId: "987654321098765432",
      handoff: makeHandoff(),
    });

    expect(prompt).toContain(
      "Bound Discord Application ID: 123456789012345678",
    );
    expect(prompt).toContain(
      "https://discord.com/developers/applications/123456789012345678/information",
    );
    expect(prompt).toContain("Do NOT click 'New Application'");
    expect(prompt).not.toContain("click 'New Application', name it");
    expect(prompt).toContain("Reconnect bot");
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

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function Harness({
    endpoint = makeEndpoint(),
    repairing = false,
    setupError = null,
    progressClient,
    queryClient: externalQueryClient,
    onAgentProgressActiveChange,
    onAgentProgressFinished,
    onSubmit = () => {},
  }: {
    endpoint?: ChatEndpoint;
    repairing?: boolean;
    setupError?: string | null;
    progressClient: AgentSetupProgressClient;
    queryClient?: QueryClient;
    onAgentProgressActiveChange?: (active: boolean) => void;
    onAgentProgressFinished?: () => void;
    onSubmit?: () => void;
  }) {
    const [applicationId, setApplicationId] = useState(
      endpoint.botExternalId ?? "",
    );
    const [botToken, setBotToken] = useState("");
    const [guildId, setGuildId] = useState(endpoint.providerAccountId ?? "");
    const [internalQueryClient] = useState(
      () =>
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        }),
    );
    const client = externalQueryClient ?? internalQueryClient;

    return (
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <DiscordCredentialsStep
            endpoint={endpoint}
            companyPrefix="DIS"
            agentName="Maya"
            repairing={repairing}
            applicationId={applicationId}
            botToken={botToken}
            guildId={guildId}
            setupError={setupError}
            submitting={false}
            instanceUrl="http://127.0.0.1:3100"
            progressClient={progressClient}
            progressAccountId="local-board"
            onAgentProgressActiveChange={onAgentProgressActiveChange}
            onAgentProgressFinished={onAgentProgressFinished}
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

  it("auto-opens Advanced on reconnect or connection error and rejects mismatched Application IDs", async () => {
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
    const client: AgentSetupProgressClient = {
      create: vi.fn().mockResolvedValue(handoff),
      get: vi.fn().mockResolvedValue(handoff.progress),
      getDiscordBot: vi.fn().mockResolvedValue({
        applicationId: "999999999999999999",
        guildId: "987654321098765432",
        botToken: validToken,
      }),
    };

    await act(async () => {
      root.render(
        <Harness
          endpoint={makeEndpoint({
            botExternalId: "123456789012345678",
            providerAccountId: "987654321098765432",
          })}
          repairing
          setupError="Discord rejected the bot token."
          progressClient={client}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        "permanently bound to Application ID 123456789012345678",
      );
    });
    expect(container.textContent).toContain("Connection failed");
    const appIdInput = container.querySelector<HTMLInputElement>(
      "#discord-application-id",
    );
    expect(appIdInput?.value).toBe("123456789012345678");
  });

  it("populates credentials automatically, preserves manual user edits across later checklist updates, and loads credentials when returning to a finished checklist", async () => {
    const validToken = [
      "syntheticBotTokenPartOne12",
      "part2x",
      "syntheticBotTokenSignature12345",
    ].join(".");
    let progressState: AgentSetupProgress = {
      ...makeHandoff().progress,
      status: "in_progress",
      hasDiscordBot: true,
      updatedAt: "2026-12-30T00:05:00.000Z",
    };
    const handoff = makeHandoff(progressState);
    // Simulate returning from an earlier visit after the agent already finished.
    sessionStorage.setItem(
      "paperclip:agent-setup-progress:local-board:co-1:discord_bot_connection:ep-discord-1",
      JSON.stringify(makeHandoff({ status: "waiting" })),
    );

    const onSubmit = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const create = vi.fn().mockResolvedValue(handoff);
    const client: AgentSetupProgressClient = {
      create,
      get: vi.fn(async () => progressState),
      getDiscordBot: vi.fn().mockResolvedValue({
        applicationId: "123456789012345678",
        guildId: "987654321098765432",
        botToken: validToken,
      }),
    };

    progressState = {
      ...progressState,
      status: "done",
      updatedAt: "2026-12-30T00:06:00.000Z",
    };

    await act(async () => {
      root.render(
        <Harness
          progressClient={client}
          queryClient={queryClient}
          onSubmit={onSubmit}
        />,
      );
    });

    const readyBanner = await vi.waitFor(() => {
      const banner = container.querySelector(
        '[data-testid="agent-discord-bot-ready"]',
      );
      expect(banner).not.toBeNull();
      return banner!;
    });
    // Returning to an unconfigured draft kept the completed checklist rather than renewing it.
    expect(create).not.toHaveBeenCalled();
    expect(readyBanner.textContent).toContain("123456789012345678");
    expect(readyBanner.textContent).toContain("987654321098765432");
    expect(container.textContent).not.toContain(validToken);

    // User opens Advanced and corrects Server ID manually.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="discord-advanced-toggle"]',
        )!
        .click();
    });
    const serverInput = container.querySelector<HTMLInputElement>(
      "#discord-server-id",
    )!;
    await act(async () => {
      setInputValue(serverInput, "111111111111111111");
    });
    expect(serverInput.value).toBe("111111111111111111");

    // Subsequent checklist query refresh bumps updatedAt; manual correction must NOT be overwritten.
    progressState = {
      ...progressState,
      updatedAt: "2026-12-30T00:07:00.000Z",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentSetupProgress("prog-discord-1"),
      });
    });
    expect(
      container.querySelector<HTMLInputElement>("#discord-server-id")!.value,
    ).toBe("111111111111111111");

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

  it("preserves unread replacement credentials when returning to a reconnect even after background endpoint updates", async () => {
    const replacementToken = [
      "syntheticReplacementPart1",
      "part2x",
      "syntheticReplacementSignature12345",
    ].join(".");
    // Background Gateway health checks can update endpoint.updatedAt after the agent finishes;
    // unread replacement credentials must still be preserved until Reconnect bot succeeds.
    const reconnectingEndpoint = makeEndpoint({
      status: "attention",
      botExternalId: "123456789012345678",
      providerAccountId: "987654321098765432",
      updatedAt: "2026-12-30T00:10:00.000Z",
      setup: { step: "complete", botTokenConfigured: true },
    });
    const completedProgress: AgentSetupProgress = {
      ...makeHandoff().progress,
      status: "done",
      hasDiscordBot: true,
      updatedAt: "2026-12-30T00:06:00.000Z",
    };
    sessionStorage.setItem(
      "paperclip:agent-setup-progress:local-board:co-1:discord_bot_connection:ep-discord-1",
      JSON.stringify(makeHandoff({ status: "waiting" })),
    );

    const create = vi.fn();
    const client: AgentSetupProgressClient = {
      create,
      get: vi.fn(async () => completedProgress),
      getDiscordBot: vi.fn().mockResolvedValue({
        applicationId: "123456789012345678",
        guildId: "987654321098765432",
        botToken: replacementToken,
      }),
    };

    await act(async () => {
      root.render(
        <Harness
          endpoint={reconnectingEndpoint}
          repairing
          progressClient={client}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="agent-discord-bot-ready"]'),
      ).not.toBeNull();
    });
    expect(create).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLInputElement>("#discord-bot-token")?.value,
    ).toBe(replacementToken);
  });

  it("stops active polling when the checklist expires, finishes, or unmounts", async () => {
    let progressState: AgentSetupProgress = {
      ...makeHandoff().progress,
      status: "in_progress",
      items: [
        {
          key: "check-discord",
          title: "Open Discord Developer Portal",
          status: "in_progress",
          detail: null,
        },
      ],
    };
    const handoff = makeHandoff(progressState);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const activeStates: boolean[] = [];
    const onFinished = vi.fn();
    const client: AgentSetupProgressClient = {
      create: vi.fn().mockResolvedValue(handoff),
      get: vi.fn(async () => progressState),
    };

    await act(async () => {
      root.render(
        <Harness
          progressClient={client}
          queryClient={queryClient}
          onAgentProgressActiveChange={(active) => activeStates.push(active)}
          onAgentProgressFinished={onFinished}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(activeStates.at(-1)).toBe(true);
    });

    // Expiry while in_progress must stop active polling immediately.
    progressState = {
      ...progressState,
      expiresAt: "2020-01-01T00:00:00.000Z",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentSetupProgress("prog-discord-1"),
      });
    });
    await vi.waitFor(() => {
      expect(activeStates.at(-1)).toBe(false);
    });

    // Renewing / resuming non-expired in_progress turns polling back on, then finishing turns it off and triggers one-shot finish callback.
    progressState = {
      ...progressState,
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentSetupProgress("prog-discord-1"),
      });
    });
    await vi.waitFor(() => {
      expect(activeStates.at(-1)).toBe(true);
    });

    progressState = {
      ...progressState,
      status: "done",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentSetupProgress("prog-discord-1"),
      });
    });
    await vi.waitFor(() => {
      expect(activeStates.at(-1)).toBe(false);
      expect(onFinished).toHaveBeenCalledTimes(1);
    });

    // Unmounting while active also clears active polling.
    progressState = {
      ...progressState,
      status: "in_progress",
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentSetupProgress("prog-discord-1"),
      });
    });
    await vi.waitFor(() => {
      expect(activeStates.at(-1)).toBe(true);
    });
    await act(async () => {
      root.unmount();
    });
    expect(activeStates.at(-1)).toBe(false);
    // Recreate root for afterEach cleanup.
    root = createRoot(container);
  });
});

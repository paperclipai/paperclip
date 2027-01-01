// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RecommendRoutineTemplateInteraction,
  RecommendRoutineTemplatePayload,
  RoutineTemplateConnectionStatus,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { projectsApi } from "@/api/projects";
import { routineTemplatesApi } from "@/api/routine-templates";
import { ConnectedRoutineTemplateOfferCard } from "./ConnectedRoutineTemplateOfferCard";
import { RoutineTemplateOfferCard } from "./RoutineTemplateOfferCard";

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: vi.fn() }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn(),
  },
}));

vi.mock("@/api/routine-templates", () => ({
  routineTemplatesApi: {
    list: vi.fn(),
    get: vi.fn(),
    install: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
    get: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn(),
  },
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

function makeOfferInteraction(
  overrides: Partial<RecommendRoutineTemplateInteraction> = {},
): RecommendRoutineTemplateInteraction {
  return {
    id: "offer-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "recommend_routine_template",
    status: "pending",
    continuationPolicy: "none",
    resolverPolicy: "human_only",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicyProvenance: "inherited",
    effectiveResolverPolicySource: "requested",
    legacyResolverPolicyAliases: {
      requested: "board_only",
      effective: "board_only",
    },
    createdByAgentId: "00000000-0000-4000-8000-000000000001",
    createdAt: "2026-04-20T14:00:00.000Z",
    updatedAt: "2026-04-20T14:00:00.000Z",
    payload: {
      version: 1,
      templateKey: "paperclipai/routines/hourly-pr-followup",
      templateSlug: "hourly-pr-followup",
      templateName: "Hourly PR follow-up",
      templateTagline: "Keeps your open GitHub PRs moving.",
      category: "engineering",
      icon: "git-pull-request",
      reason: "Pre-filled for your GitHub account.",
      recommendedTitle: "Hourly PR follow-up",
      instructions: "Check open PRs by `{{github_author}}` using policy `{{merge_mode}}`.",
      sampleOutput: "**PR follow-up**\n- Merged #4182",
      schedule: { frequency: "hourly", minute: 0 },
      cadenceLabel: "Every hour",
      timezone: "America/Chicago",
      assigneeAgentId: "00000000-0000-4000-8000-000000000001",
      assigneeAgentName: "Codie",
      projectId: "10000000-0000-4000-8000-000000000001",
      projectName: "Paperclip Core",
      requiredConnections: ["github"],
      optionalConnections: [],
      recommendedSkills: ["paperclipai/paperclip/pr-gardening"],
      setupFields: [
        {
          key: "github_author",
          label: "GitHub username",
          type: "text",
          default: "cryppadotta",
          required: true,
        },
        {
          key: "merge_mode",
          label: "Merge mode",
          type: "select",
          default: "auto_merge",
          options: [
            { value: "auto_merge", label: "Merge automatically" },
            { value: "ask_first", label: "Ask first" },
          ],
        },
      ],
      setupValues: {
        github_author: "cryppadotta",
        merge_mode: "auto_merge",
      },
    },
    result: null,
    ...overrides,
  };
}

const AGENTS = [
  { id: "00000000-0000-4000-8000-000000000001", name: "Codie", role: "engineer" },
  { id: "00000000-0000-4000-8000-000000000002", name: "Mayer", role: "general" },
];

const PROJECTS = [
  { id: "10000000-0000-4000-8000-000000000001", name: "Paperclip Core" },
];

describe("RoutineTemplateOfferCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("expands instructions with placeholder rendering, switches to sample output, customizes, and accepts", async () => {
    const onAccept = vi.fn(async () => ({
      routineId: "routine-new-1",
      routineTitle: "My Custom PR Bot",
      cadenceLabel: "Every hour",
      status: "active" as const,
    }));
    const onOpenRoutine = vi.fn();

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[
            {
              service: "github",
              required: true,
              status: "connected",
              accountLabel: "cryppadotta",
              connectionId: "conn-1",
            },
          ]}
          onAccept={onAccept}
          onOpenRoutine={onOpenRoutine}
        />,
      );
    });

    const card = container.querySelector('[data-testid="routine-template-offer-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Codie recommended a routine");
    expect(card?.textContent).toContain("Hourly PR follow-up");

    // Expand instructions
    const inspectButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Inspect routine instructions"),
    );
    expect(inspectButton).toBeTruthy();
    await act(async () => {
      inspectButton!.click();
    });
    expect(container.textContent).toContain("cryppadotta");
    expect(container.textContent).toContain("Installs as your own editable copy");

    // Switch to Sample output tab
    const sampleTab = Array.from(container.querySelectorAll('[role="tab"]')).find((btn) =>
      btn.textContent?.includes("Sample output"),
    ) as HTMLButtonElement | undefined;
    expect(sampleTab).toBeTruthy();
    await act(async () => {
      sampleTab!.click();
    });
    expect(container.textContent).toContain("Merged #4182");

    // Open Customize and change title
    const customizeButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Customize"),
    );
    expect(customizeButton).toBeTruthy();
    await act(async () => {
      customizeButton!.click();
    });
    const titleInput = container.querySelector<HTMLInputElement>("#offer-1-title");
    expect(titleInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(titleInput, "My Custom PR Bot");
      titleInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Install routine
    const installButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    );
    expect(installButton).toBeTruthy();
    await act(async () => {
      installButton!.click();
    });

    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "My Custom PR Bot",
        assigneeAgentId: "00000000-0000-4000-8000-000000000001",
        projectId: "10000000-0000-4000-8000-000000000001",
        startPaused: false,
        setupValues: {
          github_author: "cryppadotta",
          merge_mode: "auto_merge",
        },
      }),
    );

    // Accepted receipt renders with Open & edit link
    const accepted = container.querySelector('[data-testid="routine-template-offer-accepted"]');
    expect(accepted).not.toBeNull();
    expect(accepted?.textContent).toContain("Routine installed:");
    expect(accepted?.textContent).toContain("My Custom PR Bot");

    const openBtn = Array.from(accepted!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open & edit"),
    );
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
    });
    expect(onOpenRoutine).toHaveBeenCalledWith("routine-new-1");
  });

  it("handles missing connections with Install paused and updates to ready when connected", async () => {
    const onAccept = vi.fn(async () => ({
      routineId: "routine-paused",
      routineTitle: "Hourly PR follow-up",
      cadenceLabel: "Every hour",
      status: "paused" as const,
    }));
    const onConnectService = vi.fn();
    const missingConnections: RoutineTemplateConnectionStatus[] = [
      {
        service: "sentry",
        required: true,
        status: "missing",
        accountLabel: null,
        connectionId: null,
      },
    ];

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={missingConnections}
          onAccept={onAccept}
          onConnectService={onConnectService}
        />,
      );
    });

    expect(container.textContent).toContain("Needs Sentry");
    const installPausedBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install paused"),
    );
    expect(installPausedBtn).toBeTruthy();

    // Clicking Connect Sentry marks it connected locally and switches CTA to Install routine
    const connectBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Connect Sentry"),
    );
    expect(connectBtn).toBeTruthy();
    await act(async () => {
      connectBtn!.click();
    });

    expect(onConnectService).toHaveBeenCalledWith("sentry");
    const readyInstallBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    );
    expect(readyInstallBtn).toBeTruthy();
  });

  it("shows already-installed guard with Install another copy", async () => {
    const onOpenRoutine = vi.fn();

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[]}
          installedRoutines={[
            { id: "routine-existing-1", title: "Existing PR watcher", status: "active" },
          ]}
          onOpenRoutine={onOpenRoutine}
        />,
      );
    });

    expect(container.textContent).toContain("You already have");
    expect(container.textContent).toContain("Existing PR watcher");
    expect(container.textContent).toContain("Install another copy");

    const openExisting = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open existing"),
    );
    await act(async () => {
      openExisting!.click();
    });
    expect(onOpenRoutine).toHaveBeenCalledWith("routine-existing-1");
  });

  it("handles decline and undo decline cleanly", async () => {
    const onDecline = vi.fn(async () => undefined);
    const onUndoDecline = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[]}
          onDecline={onDecline}
          onUndoDecline={onUndoDecline}
        />,
      );
    });

    const noThanksBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("No thanks"),
    );
    expect(noThanksBtn).toBeTruthy();
    await act(async () => {
      noThanksBtn!.click();
    });

    expect(onDecline).toHaveBeenCalledTimes(1);
    const declined = container.querySelector('[data-testid="routine-template-offer-declined"]');
    expect(declined).not.toBeNull();
    expect(declined?.textContent).toContain("Skipped routine recommendation");

    const undoBtn = Array.from(declined!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Undo"),
    );
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });

    expect(onUndoDecline).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="routine-template-offer-card"]')).not.toBeNull();
  });

  it("surfaces inline error with Retry while preserving settings", async () => {
    const onAccept = vi
      .fn()
      .mockRejectedValueOnce(new Error("Temporary server error"))
      .mockResolvedValueOnce({
        routineId: "routine-retry-ok",
        routineTitle: "Hourly PR follow-up",
        cadenceLabel: "Every hour",
        status: "active" as const,
      });

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[]}
          onAccept={onAccept}
          onOpenRoutine={vi.fn()}
        />,
      );
    });

    const installBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    );
    await act(async () => {
      installBtn!.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Temporary server error");

    const retryBtn = Array.from(alert!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });

    expect(onAccept).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="routine-template-offer-accepted"]')).not.toBeNull();
  });

  it("retries decline (not install) when a decline action fails and the user clicks Retry", async () => {
    const onAccept = vi.fn();
    let declineAttempts = 0;
    const onDecline = vi.fn(async () => {
      declineAttempts += 1;
      if (declineAttempts === 1) {
        throw new Error("Could not record skip");
      }
    });

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[
            {
              service: "github",
              required: true,
              status: "connected",
              accountLabel: "cryppadotta",
              connectionId: "conn-1",
            },
          ]}
          onAccept={onAccept}
          onDecline={onDecline}
        />,
      );
    });

    const declineBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("No thanks"),
    );
    expect(declineBtn).toBeTruthy();
    await act(async () => {
      declineBtn!.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not record skip");
    expect(onDecline).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();

    const retryBtn = Array.from(alert!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });

    expect(onDecline).toHaveBeenCalledTimes(2);
    expect(onAccept).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="routine-template-offer-declined"]')).not.toBeNull();
  });

  it("surfaces Undo failure error and retries onUndoDecline when clicking Retry on a declined card", async () => {
    let undoAttempts = 0;
    const onUndoDecline = vi.fn(async () => {
      undoAttempts += 1;
      if (undoAttempts === 1) {
        throw new Error("Could not restore recommendation");
      }
    });

    const declinedInteraction = {
      ...makeOfferInteraction(),
      status: "rejected" as const,
      result: { version: 1 as const, decision: "declined" as const },
    };

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={declinedInteraction}
          agents={AGENTS}
          projects={PROJECTS}
          onUndoDecline={onUndoDecline}
        />,
      );
    });

    const undoBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Undo"),
    );
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not restore recommendation");
    expect(onUndoDecline).toHaveBeenCalledTimes(1);

    const retryBtn = Array.from(alert!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });

    expect(onUndoDecline).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="routine-template-offer-card"]')).not.toBeNull();
  });

  it("does not assume required connections are connected when live connections are loading or unavailable", async () => {
    const onAccept = vi.fn(async () => ({
      routineId: "routine-paused-safe",
      routineTitle: "Hourly PR follow-up",
      cadenceLabel: "Every hour",
      status: "paused" as const,
    }));

    // Loading state: connections omitted, connectionsLoading=true, requiredConnections=["github"]
    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connectionsLoading
          onAccept={onAccept}
          onOpenRoutine={vi.fn()}
        />,
      );
    });

    const unknownStatus = container.querySelector('[data-testid="routine-template-connections-unknown"]');
    expect(unknownStatus).not.toBeNull();
    expect(unknownStatus?.textContent).toContain("Checking connections…");
    expect(container.textContent).not.toContain("Paperclip only");
    const installPausedBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install paused"),
    );
    expect(installPausedBtn).toBeTruthy();

    // Error state: connections omitted, connectionsError=true
    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={makeOfferInteraction()}
          agents={AGENTS}
          projects={PROJECTS}
          connectionsError
          onAccept={onAccept}
          onOpenRoutine={vi.fn()}
        />,
      );
    });

    const errorStatus = container.querySelector('[data-testid="routine-template-connections-unknown"]');
    expect(errorStatus?.textContent).toContain("Connection status unavailable");
    const errorInstallBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install paused"),
    );
    expect(errorInstallBtn).toBeTruthy();

    await act(async () => {
      errorInstallBtn!.click();
    });
    expect(onAccept).toHaveBeenCalledWith(expect.objectContaining({ startPaused: true }));
  });

  it("updates inspected instructions live when setup fields change using instructionTemplate or detailInstructions", async () => {
    const base = makeOfferInteraction();
    const payloadWithTemplate: RecommendRoutineTemplatePayload & {
      instructionTemplate?: string | null;
    } = {
      ...base.payload,
      // Simulate server storing already-rendered instructions alongside raw instructionTemplate
      instructions: "Check open PRs by `cryppadotta` using policy `auto_merge`.",
      instructionTemplate: "Check open PRs by `{{github_author}}` using policy `{{merge_mode}}`.",
    };

    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={{ ...base, payload: payloadWithTemplate }}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[
            {
              service: "github",
              required: true,
              status: "connected",
              accountLabel: "cryppadotta",
              connectionId: "conn-1",
            },
          ]}
          defaultInspectOpen
          defaultCustomizeOpen
        />,
      );
    });

    expect(container.textContent).toContain("Check open PRs by cryppadotta");

    const authorInput = container.querySelector<HTMLInputElement>("#offer-1-field-github_author");
    expect(authorInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(authorInput, "octocat");
      authorInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(container.textContent).toContain("Check open PRs by octocat");

    // Older offer without payload.instructionTemplate still updates live when detailInstructions is provided
    await act(async () => {
      root.render(
        <RoutineTemplateOfferCard
          interaction={{
            ...base,
            payload: {
              ...base.payload,
              instructions: "Check open PRs by `cryppadotta`.",
            },
          }}
          agents={AGENTS}
          projects={PROJECTS}
          connections={[
            {
              service: "github",
              required: true,
              status: "connected",
              accountLabel: "cryppadotta",
              connectionId: "conn-1",
            },
          ]}
          detailInstructions="Track PRs for `{{github_author}}`."
          defaultInspectOpen
          defaultCustomizeOpen
        />,
      );
    });

    expect(container.textContent).toContain("Track PRs for octocat.");
  });
});

describe("ConnectedRoutineTemplateOfferCard", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    vi.clearAllMocks();
  });

  it("returns null and disables card queries when enableInstallableRoutines is false", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
      enableInstallableRoutines: false,
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedRoutineTemplateOfferCard interaction={makeOfferInteraction()} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(instanceSettingsApi.getExperimental).toHaveBeenCalledTimes(1);
    });

    expect(container.querySelector('[data-testid="routine-template-offer-card"]')).toBeNull();
    expect(container.innerHTML).toBe("");
    expect(routineTemplatesApi.get).not.toHaveBeenCalled();
    expect(agentsApi.list).not.toHaveBeenCalled();
    expect(agentsApi.get).not.toHaveBeenCalled();
    expect(projectsApi.list).not.toHaveBeenCalled();
  });

  it("renders the offer card and hydrates detail when enableInstallableRoutines is true", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
      enableInstallableRoutines: true,
    } as never);
    vi.mocked(agentsApi.get).mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000001",
      name: "Codie",
      role: "engineer",
    } as never);
    vi.mocked(agentsApi.list).mockResolvedValue(AGENTS as never);
    vi.mocked(projectsApi.list).mockResolvedValue(PROJECTS as never);
    vi.mocked(routineTemplatesApi.get).mockResolvedValue({
      slug: "hourly-pr-followup",
      instructions: "Live template for `{{github_author}}`.",
      connections: [
        {
          service: "github",
          required: true,
          status: "connected",
          accountLabel: "cryppadotta",
          connectionId: "conn-1",
        },
      ],
      installedRoutines: [],
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedRoutineTemplateOfferCard interaction={makeOfferInteraction()} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="routine-template-offer-card"]')).not.toBeNull();
    });
    await vi.waitFor(() => {
      expect(routineTemplatesApi.get).toHaveBeenCalledWith(
        "company-1",
        "hourly-pr-followup",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(container.textContent).toContain("GitHub (cryppadotta)");
  });
});

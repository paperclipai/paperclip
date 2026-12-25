// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineTemplateDetail } from "@paperclipai/shared";
import { routineTemplatesApi } from "@/api/routine-templates";
import { queryKeys } from "@/lib/queryKeys";
import { RoutineTemplateDirectory } from "./RoutineTemplateDirectory";
import {
  ConnectedRoutineTemplateStarterShelf,
  RoutineTemplateStarterShelf,
} from "./RoutineTemplateStarterShelf";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/api/routine-templates", () => ({
  routineTemplatesApi: {
    list: vi.fn(),
    get: vi.fn(),
    install: vi.fn(),
  },
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: vi.fn() }),
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!globalThis.ResizeObserver) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }
});

const DEFAULT_POLICIES = {
  priority: "medium",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  activityGatePolicy: "always",
};

const TEMPLATES: RoutineTemplateDetail[] = [
  {
    key: "paperclipai/routines/morning-open-loops",
    slug: "morning-open-loops",
    name: "Morning open-loops briefing",
    tagline: "Scans inbox and pending approvals into a concise morning summary.",
    category: "chief-of-staff",
    icon: "sunrise",
    tags: ["briefing", "inbox"],
    recommendedRole: "general",
    defaultSchedule: { frequency: "weekdays", hour: 7, minute: 30 },
    defaultCadenceLabel: "Weekdays at 7:30 AM",
    estimatedReadMinutes: 1,
    requiredConnections: [],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: true,
    installedRoutines: [
      { id: "routine-existing-loops", title: "Daily open loops", status: "active" },
    ],
    connections: [],
    suggestedAgent: {
      id: "00000000-0000-4000-8000-000000000002",
      name: "Mayer",
      reason: "Chief of Staff",
    },
    hasSampleOutput: true,
    contentHash: "hash-open-loops",
    instructions: "## Morning scan\nList open loops.",
    rawMarkdown: "---\nname: Morning open-loops briefing\n---\n\n## Morning scan\nList open loops.",
    sampleOutput: "**Morning open loops**\n1. Merge ACME-42",
    setupFields: [],
    defaultPolicies: DEFAULT_POLICIES,
  },
  {
    key: "paperclipai/routines/hourly-pr-followup",
    slug: "hourly-pr-followup",
    name: "Hourly PR follow-up",
    tagline: "Fixes failing CI and merges green pull requests.",
    category: "engineering",
    icon: "git-pull-request",
    tags: ["github", "pr"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "hourly", minute: 0 },
    defaultCadenceLabel: "Every hour",
    estimatedReadMinutes: 1,
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 1,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "cryppadotta",
        connectionId: "conn-gh",
      },
    ],
    suggestedAgent: {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Codie",
      reason: "Engineer",
    },
    hasSampleOutput: true,
    contentHash: "hash-pr",
    instructions: "Track PRs by `{{github_author}}`.",
    rawMarkdown: "---\nname: Hourly PR follow-up\n---\n\nTrack PRs by `{{github_author}}`.",
    sampleOutput: "**PR follow-up**\n- #4182 merged",
    setupFields: [
      {
        key: "github_author",
        label: "GitHub username",
        type: "text",
        default: "cryppadotta",
        required: true,
      },
    ],
    defaultPolicies: DEFAULT_POLICIES,
  },
  {
    key: "paperclipai/routines/sentry-triage-repair",
    slug: "sentry-triage-repair",
    name: "Sentry triage and repair",
    tagline: "Triages new Sentry spikes and drafts fixes.",
    category: "quality-ops",
    icon: "bug",
    tags: ["sentry"],
    recommendedRole: "qa",
    defaultSchedule: { frequency: "hourly", intervalHours: 6, minute: 0 },
    defaultCadenceLabel: "Every 6 hours",
    estimatedReadMinutes: 1,
    requiredConnections: ["sentry"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "sentry",
        required: true,
        status: "missing",
        accountLabel: null,
        connectionId: null,
      },
    ],
    suggestedAgent: {
      id: "00000000-0000-4000-8000-000000000003",
      name: "Bug Bot",
      reason: "QA",
    },
    hasSampleOutput: false,
    contentHash: "hash-sentry",
    instructions: "Triage Sentry issues.",
    rawMarkdown: "---\nname: Sentry triage and repair\n---\n\nTriage Sentry issues.",
    sampleOutput: null,
    setupFields: [],
    defaultPolicies: DEFAULT_POLICIES,
  },
];

const AGENTS = [
  { id: "00000000-0000-4000-8000-000000000001", name: "Codie", role: "engineer" },
  { id: "00000000-0000-4000-8000-000000000002", name: "Mayer", role: "general" },
  { id: "00000000-0000-4000-8000-000000000003", name: "Bug Bot", role: "qa" },
];

describe("RoutineTemplateDirectory", () => {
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

  it("filters templates by category, Ready now toggle, and search query", async () => {
    const onInstall = vi.fn();

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          templates={TEMPLATES}
          agents={AGENTS}
          onInstall={onInstall}
          onOpenRoutine={vi.fn()}
          onConnectService={vi.fn()}
        />,
      );
    });

    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(3);
    expect(container.textContent).toContain("Needs Sentry");
    expect(container.textContent).toContain("Ready");

    // Toggle Ready now -> hides Sentry (missing connection)
    const readyNowBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Ready now"),
    );
    expect(readyNowBtn).toBeTruthy();
    await act(async () => {
      readyNowBtn!.click();
    });
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(2);
    expect(container.textContent).not.toContain("Sentry triage and repair");

    // Filter by Engineering category -> only Hourly PR follow-up
    const engineeringBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Engineering",
    );
    expect(engineeringBtn).toBeTruthy();
    await act(async () => {
      engineeringBtn!.click();
    });
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(container.textContent).toContain("Hourly PR follow-up");

    // Search for non-existent query -> empty state + Reset filters
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search routine templates"]',
    );
    expect(searchInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(searchInput, "nonexistent-xyz");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("No routine templates match");

    const resetBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Reset filters"),
    );
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn!.click();
    });
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(3);
  });

  it("opens Inspector Sheet, switches tabs and Raw Markdown, and installs a template", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-installed-pr",
        title: "Hourly PR follow-up",
        status: "active",
        originKind: "catalog_template",
        originId: "paperclipai/routines/hourly-pr-followup",
      },
      triggerId: "trigger-1",
      cadenceLabel: "Every hour",
      timezone: "America/Chicago",
      startPaused: false,
    }));
    const onOpenRoutine = vi.fn();

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          templates={TEMPLATES}
          agents={AGENTS}
          timezone="America/Chicago"
          onInstall={onInstall}
          onOpenRoutine={onOpenRoutine}
          onConnectService={vi.fn()}
        />,
      );
    });

    // Open Hourly PR follow-up tile
    const tileBtn = Array.from(container.querySelectorAll('[role="listitem"] button')).find((btn) =>
      btn.textContent?.includes("Hourly PR follow-up"),
    ) as HTMLButtonElement | undefined;
    expect(tileBtn).toBeTruthy();
    await act(async () => {
      tileBtn!.click();
    });

    // Sheet renders in document.body portal
    expect(document.body.textContent).toContain("Track PRs by cryppadotta");

    // Toggle Raw Markdown
    const rawBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Raw Markdown"),
    );
    expect(rawBtn).toBeTruthy();
    await act(async () => {
      rawBtn!.click();
    });
    const rawPre = document.body.querySelector('[data-testid="template-inspector-raw-markdown"]');
    expect(rawPre?.textContent).toContain("name: Hourly PR follow-up");

    // Switch to Sample output tab
    const sampleTab = Array.from(document.body.querySelectorAll('[role="tab"]')).find((btn) =>
      btn.textContent?.includes("Sample output"),
    ) as HTMLButtonElement | undefined;
    expect(sampleTab).toBeTruthy();
    await act(async () => {
      sampleTab!.click();
    });
    expect(document.body.textContent).toContain("#4182 merged");

    // Click Install routine
    const installBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });

    expect(onInstall).toHaveBeenCalledTimes(1);
    expect(onInstall).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "hourly-pr-followup" }),
      expect.objectContaining({
        title: "Hourly PR follow-up",
        assigneeAgentId: "00000000-0000-4000-8000-000000000001",
        startPaused: false,
      }),
    );

    const banner = document.body.querySelector('[data-testid="template-inspector-installed-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Routine installed");

    const openEditBtn = Array.from(banner!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open & edit routine"),
    );
    expect(openEditBtn).toBeTruthy();
    await act(async () => {
      openEditBtn!.click();
    });
    expect(onOpenRoutine).toHaveBeenCalledWith("routine-installed-pr");
  });

  it("defaults to Install paused when a required connection is missing", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-sentry-paused",
        title: "Sentry triage and repair",
        status: "paused",
        originKind: "catalog_template",
        originId: "paperclipai/routines/sentry-triage-repair",
      },
      triggerId: "trigger-2",
      cadenceLabel: "Every 6 hours",
      timezone: "America/Chicago",
      startPaused: true,
    }));

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          templates={TEMPLATES}
          agents={AGENTS}
          initialSelectedSlug="sentry-triage-repair"
          onInstall={onInstall}
          onOpenRoutine={vi.fn()}
          onConnectService={vi.fn()}
        />,
      );
    });

    expect(document.body.textContent).toContain("Sentry is not connected yet");
    const installPausedBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install paused"),
    );
    expect(installPausedBtn).toBeTruthy();

    await act(async () => {
      installPausedBtn!.click();
    });

    expect(onInstall).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "sentry-triage-repair" }),
      expect.objectContaining({ startPaused: true }),
    );
    expect(document.body.textContent).toContain("Installed as a paused routine");
  });

  it("renders catalog errors with Retry on RoutineTemplateStarterShelf and defers routines list invalidation until the Inspector closes", async () => {
    const onRetry = vi.fn();
    await act(async () => {
      root.render(
        <RoutineTemplateStarterShelf
          templates={[]}
          templatesError="Could not load routine templates"
          onRetryTemplates={onRetry}
          onInstall={vi.fn()}
        />,
      );
    });

    const alert = container.querySelector('[data-testid="routine-template-starter-shelf-error"]');
    expect(alert?.textContent).toContain("Could not load routine templates");
    const retryBtn = Array.from(alert!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Connected shelf keeps the Inspector mounted on first install until the user closes it
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const freshMorning: RoutineTemplateDetail = {
      ...TEMPLATES[0]!,
      alreadyInstalled: false,
      installedRoutines: [],
    };
    vi.mocked(routineTemplatesApi.list).mockResolvedValue([freshMorning, ...TEMPLATES.slice(1)] as never);
    vi.mocked(routineTemplatesApi.get).mockResolvedValue(freshMorning as never);
    vi.mocked(routineTemplatesApi.install).mockResolvedValue({
      routine: {
        id: "routine-first-1",
        title: "Morning open-loops briefing",
        status: "active",
        originKind: "catalog_template",
        originId: "paperclipai/routines/morning-open-loops",
      },
      triggerId: "trigger-first-1",
      cadenceLabel: "Weekdays at 7:30 AM",
      timezone: "America/Chicago",
      startPaused: false,
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectedRoutineTemplateStarterShelf companyId="co-1" agents={AGENTS} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Morning open-loops briefing");
    });

    const morningTile = Array.from(container.querySelectorAll('[role="listitem"] button')).find(
      (btn) => btn.textContent?.includes("Morning open-loops briefing"),
    ) as HTMLButtonElement | undefined;
    expect(morningTile).toBeTruthy();
    await act(async () => {
      morningTile!.click();
    });

    const installBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });

    expect(document.body.querySelector('[data-testid="template-inspector-installed-banner"]')).not.toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: queryKeys.routines.list("co-1"),
    });

    // Closing the Sheet flushes the deferred routines.list invalidation
    const closeBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Close"),
    );
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.click();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.routines.list("co-1"),
    });
    queryClient.clear();
  });

  it("describes an unassigned draft install receipt as unassigned rather than naming the suggested agent", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-unassigned-draft",
        title: "Hourly PR follow-up",
        status: "paused",
        originKind: "catalog_template",
        originId: "paperclipai/routines/hourly-pr-followup",
      },
      triggerId: "trigger-unassigned",
      cadenceLabel: "Every hour",
      timezone: "America/Chicago",
      startPaused: true,
    }));

    const templateWithoutAgents: RoutineTemplateDetail = {
      ...TEMPLATES[1]!,
      suggestedAgent: {
        id: "00000000-0000-4000-8000-000000000001",
        name: "Codie",
        reason: "Matches role engineer",
      },
    };

    const { RoutineTemplateInspectorBody } = await import("./RoutineTemplateInspector");
    await act(async () => {
      root.render(
        <RoutineTemplateInspectorBody
          template={{ ...templateWithoutAgents, suggestedAgent: null }}
          detail={{ ...templateWithoutAgents, suggestedAgent: null }}
          agents={[]}
          onInstall={onInstall}
        />,
      );
    });

    // Install with no agents (agentId defaults to __unassigned__)
    const installBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install"),
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });

    const banner = container.querySelector('[data-testid="template-inspector-installed-banner"]');
    expect(banner?.textContent).toContain("unassigned draft");
    expect(banner?.textContent).not.toContain("with Codie");
  });

  it("resets open inspector draft state when keyed by company id across company switches", async () => {
    const onInstall = vi.fn();
    const companyATemplates: RoutineTemplateDetail[] = [
      {
        ...TEMPLATES[1]!,
        setupFields: [
          {
            key: "github_author",
            label: "GitHub username",
            type: "text",
            autoFillValue: "company-a-login",
            required: true,
          },
        ],
      },
    ];
    const companyBTemplates: RoutineTemplateDetail[] = [
      {
        ...TEMPLATES[1]!,
        setupFields: [
          {
            key: "github_author",
            label: "GitHub username",
            type: "text",
            autoFillValue: "company-b-login",
            required: true,
          },
        ],
      },
    ];

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          key="company-a"
          templates={companyATemplates}
          selectedSlug="hourly-pr-followup"
          selectedDetail={companyATemplates[0]!}
          agents={AGENTS}
          onInstall={onInstall}
        />,
      );
    });

    const inputA = document.body.querySelector<HTMLInputElement>(
      'input[id$="field-github_author"]',
    );
    expect(inputA?.value).toBe("company-a-login");

    // Mutate Company A draft
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(inputA, "edited-in-company-a");
      inputA?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(inputA?.value).toBe("edited-in-company-a");

    // Switch to Company B keeping the same ?template=hourly-pr-followup slug
    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          key="company-b"
          templates={companyBTemplates}
          selectedSlug="hourly-pr-followup"
          selectedDetail={companyBTemplates[0]!}
          agents={AGENTS}
          onInstall={onInstall}
        />,
      );
    });

    const inputB = document.body.querySelector<HTMLInputElement>(
      'input[id$="field-github_author"]',
    );
    expect(inputB?.value).toBe("company-b-login");
  });
});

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

vi.mock("@/hooks/usePrimaryAgent", () => ({
  usePrimaryAgent: () => ({
    data: { primaryAgentId: "00000000-0000-4000-8000-000000000002" },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/components/LazyMarkdownEditor", () => ({
  LazyMarkdownEditor: ({
    value,
    onChange,
    ariaLabel,
  }: {
    value: string;
    onChange: (next: string) => void;
    ariaLabel?: string;
  }) => (
    <textarea
      aria-label={ariaLabel ?? "Instructions"}
      data-testid="template-instructions-editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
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
    category: "management",
    featured: true,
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
    installedBy: [
      { kind: "user", id: "user-1", name: "Alice Chen", avatarUrl: null, icon: null },
      { kind: "user", id: "user-2", name: "Bob Smith", avatarUrl: null, icon: null },
    ],
    creator: { kind: "paperclip", id: "paperclip", name: "Paperclip", avatarUrl: null, icon: null },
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
    key: "company/hourly-pr-followup",
    slug: "hourly-pr-followup",
    name: "Hourly PR follow-up",
    tagline: "Fixes failing CI and merges green pull requests.",
    category: "coding",
    featured: true,
    icon: "git-pull-request",
    tags: ["github", "pr"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "hourly", minute: 0 },
    defaultCadenceLabel: "Every hour",
    estimatedReadMinutes: 1,
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: false,
    installedRoutines: [],
    installedBy: [],
    creator: {
      kind: "agent",
      id: "00000000-0000-4000-8000-000000000001",
      name: "Codie",
      avatarUrl: null,
      icon: "code",
    },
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
    instructions: "Follow open GitHub PRs authored by the connected GitHub account.",
    rawMarkdown:
      "---\nname: Hourly PR follow-up\n---\n\nFollow open GitHub PRs authored by the connected GitHub account.",
    sampleOutput: "**PR follow-up**\n- #4182 merged",
    setupFields: [],
    defaultPolicies: DEFAULT_POLICIES,
  },
  {
    key: "company/custom-ops-check",
    slug: "custom-ops-check",
    name: "Custom ops check",
    tagline: "Triages custom alerts and drafts fixes.",
    category: "quality-ops",
    featured: false,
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
    installedBy: [],
    creator: { kind: "paperclip", id: "paperclip", name: "Paperclip", avatarUrl: null, icon: null },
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
    contentHash: "hash-ops",
    instructions: "Triage Sentry issues.",
    rawMarkdown: "---\nname: Custom ops check\n---\n\nTriage Sentry issues.",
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

const PROJECTS = [
  { id: "00000000-0000-4000-8000-000000000011", name: "Core Platform", color: "#3b82f6" },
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

  it("renders Plugin-style Most Used and category sections, shows creator credits and installed-by avatars, and filters cleanly", async () => {
    const onInstall = vi.fn();

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          scope={<nav aria-label="Routines view">My routines | Directory</nav>}
          templates={TEMPLATES}
          agents={AGENTS}
          projects={PROJECTS}
          primaryAgentId="00000000-0000-4000-8000-000000000002"
          onInstall={onInstall}
          onOpenRoutine={vi.fn()}
          onConnectService={vi.fn()}
        />,
      );
    });

    const toolbar = container.querySelector('[data-canonical-toolbar="routine-directory"]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.querySelector('nav[aria-label="Routines view"]')).not.toBeNull();
    const controls = toolbar?.querySelector('[data-testid="routine-directory-controls"]');
    expect(controls).not.toBeNull();
    expect(controls?.className).toContain("ml-auto");
    expect(controls?.querySelector('input[aria-label="Search routine templates"]')).not.toBeNull();
    expect(controls?.querySelector('button[aria-label="Filter templates"]')).not.toBeNull();

    const sectionHeadings = Array.from(container.querySelectorAll("section h2")).map((el) =>
      el.textContent?.replace(/\s+/g, " ").trim(),
    );
    expect(sectionHeadings).toEqual([
      "Most Used",
      "Management (1)",
      "Coding (1)",
      "Quality & Ops (1)",
    ]);

    const mostUsedSlugs = Array.from(
      container.querySelectorAll('#routines-most-used [role="listitem"]'),
    ).map((el) => el.getAttribute("data-template-slug"));
    expect(mostUsedSlugs).toEqual(["morning-open-loops", "hourly-pr-followup"]);

    const managementSlugs = Array.from(
      container.querySelectorAll('#routines-category-management [role="listitem"]'),
    ).map((el) => el.getAttribute("data-template-slug"));
    expect(managementSlugs).toEqual(["morning-open-loops"]);

    const codingSlugs = Array.from(
      container.querySelectorAll('#routines-category-coding [role="listitem"]'),
    ).map((el) => el.getAttribute("data-template-slug"));
    expect(codingSlugs).toEqual(["hourly-pr-followup"]);

    expect(container.textContent).not.toContain("Ready now");
    expect(container.textContent).not.toContain("Needs Sentry");
    expect(container.textContent).not.toContain("Every hour");
    expect(container.textContent).not.toContain("Weekdays at 7:30 AM");

    // Creator credits and installed-by social proof avatars are shown
    const creators = Array.from(container.querySelectorAll('[data-testid="template-creator"]')).map(
      (el) => el.textContent,
    );
    expect(creators).toContain("Paperclip");
    expect(creators).toContain("Codie");
    const installedBy = container.querySelector('[data-testid="template-installed-by"]');
    expect(installedBy).not.toBeNull();
    expect(installedBy?.getAttribute("aria-label")).toContain("Alice Chen");

    const filterBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Filter templates"]');
    expect(filterBtn).not.toBeNull();
    await act(async () => {
      filterBtn!.click();
    });

    const codieOption = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Codie",
    );
    expect(codieOption).toBeTruthy();
    await act(async () => {
      codieOption!.click();
    });
    expect(container.querySelector('[data-testid="routine-directory-sections"]')).toBeNull();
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
    expect(container.querySelector('[data-testid="routine-directory-sections"]')).not.toBeNull();
    expect(container.querySelectorAll('#routines-most-used [role="listitem"]')).toHaveLength(2);
  });

  it("opens centered Install Dialog with primary agent default, always-visible Project, normal MarkdownEditor, and no Raw/Sample/slop text", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-installed-pr",
        title: "Hourly PR follow-up",
        status: "active",
        originKind: "catalog_template",
        originId: "company/hourly-pr-followup",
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
          projects={PROJECTS}
          primaryAgentId="00000000-0000-4000-8000-000000000002"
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

    // Dialog renders in document.body portal with wider two-column layout
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain("sm:max-w-4xl");
    expect(dialog!.className).toContain("lg:max-w-5xl");
    const layout = dialog!.querySelector('[data-testid="template-inspector-layout"]');
    expect(layout?.className).toContain("md:grid-cols-5");

    // No Sample output, Raw Markdown, Rename toggle, or slop text
    expect(dialog!.textContent).not.toContain("Sample output");
    expect(dialog!.textContent).not.toContain("Raw Markdown");
    expect(dialog!.textContent).not.toContain("Starting template");
    expect(dialog!.textContent).not.toContain("Rename or pick project");

    // Only Agent, Schedule, and Project controls (no extra setup field inputs)
    expect(dialog!.textContent).toContain("Agent");
    expect(dialog!.textContent).toContain("Schedule");
    expect(dialog!.textContent).toContain("Project");
    expect(dialog!.textContent).toContain("No project");
    expect(dialog!.querySelectorAll('input[id^="inspector-field-"]')).toHaveLength(0);

    // Required connection row renders with GitHub account info
    const githubConnection = dialog!.querySelector('[data-testid="required-connection-github"]');
    expect(githubConnection).not.toBeNull();
    expect(githubConnection!.textContent).toContain("GitHub");
    expect(githubConnection!.textContent).toContain("cryppadotta");

    // Normal markdown editor is rendered with variable-free template instructions
    const editor = dialog!.querySelector<HTMLTextAreaElement>(
      '[data-testid="template-instructions-editor"]',
    );
    expect(editor).not.toBeNull();
    expect(editor!.value).toContain("Follow open GitHub PRs authored by the connected GitHub account.");

    // Click Install routine — defaults Runs as to primaryAgentId (Mayer)
    const installBtn = Array.from(dialog!.querySelectorAll("button")).find((btn) =>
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
        assigneeAgentId: "00000000-0000-4000-8000-000000000002",
        projectId: null,
        startPaused: false,
      }),
    );

    const banner = document.body.querySelector('[data-testid="template-inspector-installed-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Routine installed");

    const openBtn = Array.from(banner!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open routine"),
    );
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
    });
    expect(onOpenRoutine).toHaveBeenCalledWith("routine-installed-pr");
  });

  it("defaults to Install paused when a required connection is missing", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-ops-paused",
        title: "Custom ops check",
        status: "paused",
        originKind: "catalog_template",
        originId: "company/custom-ops-check",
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
          initialSelectedSlug="custom-ops-check"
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
      expect.objectContaining({ slug: "custom-ops-check" }),
      expect.objectContaining({ startPaused: true }),
    );
    expect(document.body.textContent).toContain("Installed as a paused routine");
  });

  it("renders catalog errors with Retry on RoutineTemplateStarterShelf and defers routines list invalidation until the modal closes", async () => {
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

    // Connected shelf keeps the modal mounted on first install until the user closes it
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

    // Closing the Dialog flushes the deferred routines.list invalidation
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
        originId: "company/hourly-pr-followup",
      },
      triggerId: "trigger-unassigned",
      cadenceLabel: "Every hour",
      timezone: "America/Chicago",
      startPaused: true,
    }));

    const templateWithoutAgents: RoutineTemplateDetail = {
      ...TEMPLATES[1]!,
      suggestedAgent: null,
    };

    const { RoutineTemplateInspectorBody } = await import("./RoutineTemplateInspector");
    await act(async () => {
      root.render(
        <RoutineTemplateInspectorBody
          template={templateWithoutAgents}
          detail={templateWithoutAgents}
          agents={[]}
          onInstall={onInstall}
        />,
      );
    });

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
        instructions: "Company A PR follow-up instructions.",
      },
    ];
    const companyBTemplates: RoutineTemplateDetail[] = [
      {
        ...TEMPLATES[1]!,
        instructions: "Company B PR follow-up instructions.",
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

    const editorA = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="template-instructions-editor"]',
    );
    expect(editorA?.value).toBe("Company A PR follow-up instructions.");

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(editorA, "Edited in company A");
      editorA?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(editorA?.value).toBe("Edited in company A");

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

    const editorB = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="template-instructions-editor"]',
    );
    expect(editorB?.value).toBe("Company B PR follow-up instructions.");
  });

  it("renders setupFields for company templates, allows customizing and resetting instructions, and rejects empty instructions", async () => {
    const onInstall = vi.fn(async () => ({
      routine: {
        id: "routine-company-custom",
        title: "Hourly PR follow-up",
        status: "active",
        originKind: "catalog_template",
        originId: "company/hourly-pr-followup",
      },
      triggerId: "trigger-company-1",
      cadenceLabel: "Every hour",
      timezone: "America/Chicago",
      startPaused: false,
    }));
    const companyTemplateWithSetupFields: RoutineTemplateDetail[] = [
      {
        ...TEMPLATES[1]!,
        instructions: "Follow open GitHub PRs by {{github_author}}.",
        setupFieldsCount: 1,
        setupFields: [
          {
            key: "github_author",
            label: "GitHub username",
            type: "text",
            default: "cryppadotta",
            required: true,
          },
        ],
      },
    ];

    await act(async () => {
      root.render(
        <RoutineTemplateDirectory
          templates={companyTemplateWithSetupFields}
          agents={AGENTS}
          projects={PROJECTS}
          initialSelectedSlug="hourly-pr-followup"
          onInstall={onInstall}
        />,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]')!;
    const authorInput = dialog.querySelector<HTMLInputElement>('input[id="inspector-field-github_author"]');
    expect(authorInput).not.toBeNull();
    expect(authorInput!.value).toBe("cryppadotta");

    const editor = dialog.querySelector<HTMLTextAreaElement>('[data-testid="template-instructions-editor"]')!;
    expect(editor.value).toBe("Follow open GitHub PRs by cryppadotta.");

    // Updating the setup field live-updates the rendered instructions preview
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      inputSetter?.call(authorInput, "octocat");
      authorInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(editor.value).toBe("Follow open GitHub PRs by octocat.");

    // Directly editing instructions disables setup fields until reset
    const textAreaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      textAreaSetter?.call(editor, "Custom PR instructions.");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("Reset instructions");
    expect(authorInput!.disabled).toBe(true);

    // Clear instructions -> shows inline error and blocks install
    await act(async () => {
      textAreaSetter?.call(editor, "   ");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("Instructions cannot be empty.");

    const installBtn = Array.from(dialog.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Install routine"),
    )!;
    await act(async () => {
      installBtn.click();
    });
    expect(onInstall).not.toHaveBeenCalled();

    // Clicking Reset instructions restores rendered template instructions and re-enables setup fields
    const resetBtn = Array.from(dialog.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Reset instructions"),
    )!;
    await act(async () => {
      resetBtn.click();
    });
    expect(authorInput!.disabled).toBe(false);
    expect(editor.value).toBe("Follow open GitHub PRs by octocat.");

    // Installing sends the updated setupValues
    await act(async () => {
      installBtn.click();
    });
    expect(onInstall).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "hourly-pr-followup" }),
      expect.objectContaining({
        setupValues: { github_author: "octocat" },
      }),
    );
  });
});

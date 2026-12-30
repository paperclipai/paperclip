// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceExperimentalSettingsSchema } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { InstanceExperimentalSettings } from "./InstanceExperimentalSettings";

const getExperimentalMock = vi.hoisted(() => vi.fn());
const updateExperimentalMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());
const hiddenSettingsSet = vi.hoisted(() => new Set<string>());

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (options?: unknown) => getExperimentalMock(options),
    updateExperimental: (patch: unknown) => updateExperimentalMock(patch),
  },
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: hiddenSettingsSet, loaded: true }),
}));

vi.mock("../lib/worktree-branding", () => ({
  getWorktreeInstanceId: () => null,
  isWorktreeRuntime: () => false,
}));

vi.mock("@/components/ClassicWorkspaceSetting", () => ({
  ClassicWorkspaceSetting: () => <div data-testid="classic-workspace-setting" />,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("InstanceExperimentalSettings", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    getExperimentalMock.mockReset();
    updateExperimentalMock.mockReset();
    setBreadcrumbsMock.mockReset();
    hiddenSettingsSet.clear();
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container.remove();
  });

  it("keeps one title and the warning above the first preference as settings load", async () => {
    let resolve!: (settings: ReturnType<typeof instanceExperimentalSettingsSchema.parse>) => void;
    getExperimentalMock.mockReturnValue(new Promise((done) => {
      resolve = done;
    }));
    const client = new QueryClient();
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });

    const title = container.querySelector("h1");
    const warning = container.querySelector('[role="alert"]');
    const first = container.querySelector('#experimental-legacy-ui');
    expect(title?.textContent).toBe("Experimental");
    expect(Array.from(container.querySelectorAll('h1, [role="alert"], #experimental-legacy-ui')))
      .toEqual([title, warning, first]);

    await act(async () => {
      resolve(instanceExperimentalSettingsSchema.parse({}));
    });
    await vi.waitFor(() => expect(container.querySelector("#experimental-enableCodeMode")).not.toBeNull());
    expect(container.querySelector('[role="alert"]')).toBe(warning);
    expect(container.querySelector('#experimental-legacy-ui')).toBe(first);
    expect(container.querySelector('#experimental-dec-chat-layout')).not.toBeNull();
    expect(container.querySelector('#experimental-pinned-agent-grid')).toBeNull();
    expect(container.querySelector('#experimental-project-based-chats')).not.toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("#experimental-enableStreamlinedUi")).toBeNull();
    expect(container.querySelector("#experimental-enableEnvironments")).toBeNull();
    expect(container.querySelector("#experimental-enableCloudTrialInference")).toBeNull();
    expect(Array.from(container.querySelectorAll("h2"), (heading) => heading.textContent))
      .not.toContain("Experimental features");
  });

  it("renders Code Mode off by default and persists enableCodeMode toggles", async () => {
    let current = instanceExperimentalSettingsSchema.parse({});
    getExperimentalMock.mockImplementation(async () => current);
    updateExperimentalMock.mockImplementation(async (patch: Partial<typeof current>) => {
      current = { ...current, ...patch };
      return current;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const card = container.querySelector("#experimental-enableCodeMode");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Code Mode");
    expect(card?.textContent).toContain("run_paperclip_script");

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle Code Mode experimental setting"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.disabled).toBe(false);

    await act(async () => {
      toggle!.click();
    });
    await flushReact();

    expect(updateExperimentalMock).toHaveBeenCalledTimes(1);
    expect(updateExperimentalMock).toHaveBeenCalledWith({ enableCodeMode: true });
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });

  it("renders Code Mode locked when managed by Paperclip Cloud", async () => {
    const initial = {
      ...instanceExperimentalSettingsSchema.parse({ enableCodeMode: false }),
      managedKeys: {
        enableCodeMode: { managed: true as const, managedBy: "paperclip-cloud" as const },
      },
    };
    getExperimentalMock.mockResolvedValue(initial);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const card = container.querySelector("#experimental-enableCodeMode");
    expect(card?.textContent).toContain("Managed by deployment");
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle Code Mode experimental setting"]',
    );
    expect(toggle?.disabled).toBe(true);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  it("renders Microsoft Teams Bot off by default and persists enableMicrosoftTeamsBot toggles", async () => {
    let current = instanceExperimentalSettingsSchema.parse({});
    getExperimentalMock.mockImplementation(async () => current);
    updateExperimentalMock.mockImplementation(async (patch: Partial<typeof current>) => {
      current = { ...current, ...patch };
      return current;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const card = container.querySelector("#experimental-enableMicrosoftTeamsBot");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Microsoft Teams Bot");

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle Microsoft Teams Bot experimental setting"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.disabled).toBe(false);

    await act(async () => {
      toggle!.click();
    });
    await flushReact();

    expect(updateExperimentalMock).toHaveBeenCalledTimes(1);
    expect(updateExperimentalMock).toHaveBeenCalledWith({ enableMicrosoftTeamsBot: true });
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });

  it("renders Microsoft Teams Bot locked when managed by Paperclip Cloud", async () => {
    const initial = {
      ...instanceExperimentalSettingsSchema.parse({ enableMicrosoftTeamsBot: false }),
      managedKeys: {
        enableMicrosoftTeamsBot: { managed: true as const, managedBy: "paperclip-cloud" as const },
      },
    };
    getExperimentalMock.mockResolvedValue(initial);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.health, {
      status: "ok",
      features: { managedByLabel: "Paperclip Cloud" },
    });
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const card = container.querySelector("#experimental-enableMicrosoftTeamsBot");
    expect(card?.textContent).toContain("Managed by Paperclip Cloud");
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle Microsoft Teams Bot experimental setting"]',
    );
    expect(toggle?.disabled).toBe(true);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  it("renders Separate Inbox + Task List in Legacy off by default and toggles enableCombinedInboxTasks", async () => {
    let current = instanceExperimentalSettingsSchema.parse({});
    expect(current.enableCombinedInboxTasks).toBe(true);
    getExperimentalMock.mockImplementation(async () => current);
    updateExperimentalMock.mockImplementation(async (patch: Partial<typeof current>) => {
      current = { ...current, ...patch };
      return current;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const legacySection = container.querySelector('section[aria-labelledby="legacy-heading"]');
    expect(legacySection).not.toBeNull();
    const card = legacySection?.querySelector("#experimental-enableCombinedInboxTasks");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Separate Inbox + Task List");

    const toggle = legacySection?.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle separate inbox and task list legacy setting"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.disabled).toBe(false);

    await act(async () => {
      toggle!.click();
    });
    await flushReact();

    expect(updateExperimentalMock).toHaveBeenCalledTimes(1);
    expect(updateExperimentalMock).toHaveBeenCalledWith({ enableCombinedInboxTasks: false });
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle!.click();
    });
    await flushReact();

    expect(updateExperimentalMock).toHaveBeenCalledTimes(2);
    expect(updateExperimentalMock).toHaveBeenLastCalledWith({ enableCombinedInboxTasks: true });
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });
});

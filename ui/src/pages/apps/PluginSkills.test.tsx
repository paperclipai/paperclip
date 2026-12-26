// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { PluginSkills } from "./PluginSkills";

const api = vi.hoisted(() => ({
  published: vi.fn(),
  catalog: vi.fn(),
  installedFull: vi.fn(),
  installedAutocomplete: vi.fn(),
  installCatalog: vi.fn(),
}));
vi.mock("@/api/mcpSkills", () => ({ mcpSkillsApi: { list: api.published } }));
vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    catalogList: api.catalog,
    list: api.installedFull,
    installCatalog: api.installCatalog,
  },
}));
vi.mock("@/api/client", () => ({
  api: {
    get: api.installedAutocomplete,
  },
}));

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

async function render(slug: string, connectionIds: string[], existingClient?: QueryClient) {
  const host = document.createElement("div");
  document.body.append(host);
  const client = existingClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <PluginSkills companyId="company-1" slug={slug} name="Linear" connectionIds={connectionIds} onNavigate={() => {}} />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { host, client, unmount: () => act(() => root.unmount()) };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PluginSkills", () => {
  it("renders nothing when a connector has no skills", async () => {
    api.published.mockResolvedValue([]);
    const view = await render("linear", ["connection-1"]);
    expect(view.host.textContent).toBe("");
    await view.unmount();
  });

  it("shows the built-in Slack skill on Slackbot and not on the Slack MCP tool connector", async () => {
    api.published.mockResolvedValue([]);
    const slackbot = await render("slackbot", []);
    expect(slackbot.host.textContent).toContain("slack");
    expect(slackbot.host.textContent).toContain("How to read and post in Slack through the governed Slack tools.");
    await slackbot.unmount();

    const slack = await render("slack", []);
    expect(slack.host.textContent).toBe("");
    await slack.unmount();
  });

  it("shows a failed read with a retry, where it used to show nothing", async () => {
    api.published.mockRejectedValue(new Error("boom"));
    const view = await render("linear", ["connection-1"]);
    expect(view.host.textContent).toContain("Skills");
    expect([...view.host.querySelectorAll("button")].some((button) => button.textContent?.includes("Retry"))).toBe(true);
    await view.unmount();
  });

  it("ignores a failed read that this plugin does not use", async () => {
    api.catalog.mockRejectedValue(new Error("boom"));
    api.installedAutocomplete.mockRejectedValue(new Error("boom"));
    const github = await render("github", []);
    expect(github.host.textContent).toContain("Skills");
    await github.unmount();
    api.published.mockResolvedValue([]);
    const linear = await render("linear", ["connection-1"]);
    expect(linear.host.textContent).toBe("");
    await linear.unmount();
  });

  it("does not offer Add skill while the installed list failed to load", async () => {
    api.catalog.mockResolvedValue([{ id: "paperclipai:bundled:software-development:github-pr-workflow", key: "github-pr-workflow", name: "github-pr-workflow", description: "Prepare a pull request." }]);
    api.installedAutocomplete.mockRejectedValue(new Error("boom"));
    const view = await render("github", []);
    expect(view.host.textContent).toContain("github-pr-workflow");
    expect(view.host.textContent).not.toContain("Add skill");
    expect([...view.host.querySelectorAll("button")].some((button) => button.textContent?.includes("Retry"))).toBe(true);
    await view.unmount();
  });

  it("reads installed skills via the lightweight ?view=autocomplete endpoint and shares the autocomplete cache key", async () => {
    api.catalog.mockResolvedValue([
      { id: "paperclipai:bundled:software-development:github-pr-workflow", key: "github-pr-workflow", name: "github-pr-workflow", description: "Prepare a pull request." },
    ]);
    api.installedAutocomplete.mockResolvedValue([
      { id: "skill-1", key: "github-pr-workflow", name: "github-pr-workflow", slug: "github-pr-workflow", description: null },
    ]);

    const view = await render("github", []);
    expect(api.installedAutocomplete).toHaveBeenCalledWith("/companies/company-1/skills?view=autocomplete");
    expect(api.installedFull).not.toHaveBeenCalled();
    expect(view.host.textContent).toContain("Added · choose agents");

    // Pre-populated autocomplete cache is reused without refetching
    api.installedAutocomplete.mockClear();
    const secondView = await render("github", [], view.client);
    expect(api.installedAutocomplete).not.toHaveBeenCalled();
    expect(secondView.host.textContent).toContain("Added · choose agents");

    await secondView.unmount();
    await view.unmount();
  });

  it("invalidates the autocomplete query after installing a catalog skill", async () => {
    api.catalog.mockResolvedValue([
      { id: "paperclipai:bundled:software-development:github-pr-workflow", key: "github-pr-workflow", name: "github-pr-workflow", description: "Prepare a pull request." },
    ]);
    api.installedAutocomplete
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "skill-1", key: "github-pr-workflow", name: "github-pr-workflow", slug: "github-pr-workflow", description: null },
      ]);
    api.installCatalog.mockResolvedValue({ id: "skill-1", key: "github-pr-workflow" });

    const view = await render("github", []);
    const addButton = [...view.host.querySelectorAll("button")].find((button) => button.textContent?.includes("Add skill"));
    expect(addButton).toBeDefined();

    await act(async () => {
      addButton!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(api.installCatalog).toHaveBeenCalledWith("company-1", {
      catalogSkillId: "paperclipai:bundled:software-development:github-pr-workflow",
    });
    expect(api.installedAutocomplete).toHaveBeenCalledTimes(2);
    expect(view.client.getQueryState([...queryKeys.companySkills.list("company-1"), "autocomplete"])?.data).toHaveLength(1);
    expect(view.host.textContent).toContain("Added · choose agents");
    await view.unmount();
  });

  it("navigates pending and declined MCP skills directly to the Skills Review tab", async () => {
    const onNavigate = vi.fn();
    api.published.mockResolvedValue([
      {
        id: "mcp-1",
        connectionId: "connection-1",
        appName: "Linear",
        name: "triage",
        description: "Triage incoming issues.",
        skillUri: "skill://triage/SKILL.md",
        status: "pending_review",
        statusReason: "new",
        manifestDigest: `sha256:${"a".repeat(64)}`,
        fileCount: 1,
        totalBytes: 512,
        requestedTools: [],
        allowedToolsApproved: false,
        nameCollision: false,
        reviewedAt: null,
        lastSeenAt: "2026-11-12T16:58:00.000Z",
      },
      {
        id: "mcp-2",
        connectionId: "connection-1",
        appName: "Linear",
        name: "release-notes",
        description: "Draft release notes.",
        skillUri: "skill://release-notes/SKILL.md",
        status: "declined",
        statusReason: null,
        manifestDigest: `sha256:${"b".repeat(64)}`,
        fileCount: 1,
        totalBytes: 512,
        requestedTools: [],
        allowedToolsApproved: false,
        nameCollision: false,
        reviewedAt: "2026-11-12T16:59:00.000Z",
        lastSeenAt: "2026-11-12T16:58:00.000Z",
      },
    ]);
    const host = document.createElement("div");
    document.body.append(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PluginSkills companyId="company-1" slug="linear" name="Linear" connectionIds={["connection-1"]} onNavigate={onNavigate} />
        </QueryClientProvider>,
      );
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const reviewButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Review");
    expect(reviewButton).toBeDefined();
    await act(async () => { reviewButton!.click(); });
    expect(onNavigate).toHaveBeenCalledWith("/skills?tab=review");

    const openInSkillsButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Open in Skills");
    expect(openInSkillsButton).toBeDefined();
    await act(async () => { openInSkillsButton!.click(); });
    expect(onNavigate).toHaveBeenNthCalledWith(2, "/skills?tab=review");
    await act(async () => root.unmount());
  });
});

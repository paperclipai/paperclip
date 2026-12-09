// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RequestConfirmationInteraction } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { ProjectGitAuthorizationRequestCard } from "./ProjectGitAuthorizationRequestCard";
import { ProjectGitConnectionChoice } from "./ProjectGitConnectionChoice";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));
vi.mock("@/api/projects", () => ({ projectsApi: { gitAuthorizationOptions: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const interaction = { id: "request", companyId: "company", status: "pending", kind: "request_confirmation",
  payload: { version: 1, prompt: "Choose access to continue", projectGitAuthorization: { version: 1, projectId: "project" } },
} as RequestConfirmationInteraction;
const clients: QueryClient[] = [];
async function render(content: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
  const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
  await act(async () => { root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return { container, async cleanup() { await act(async () => root.unmount()); container.remove(); } };
}
afterEach(() => { clients.forEach(client => client.clear()); clients.length = 0; vi.clearAllMocks(); });

describe("contextual project GitHub consent", () => {
  it("requires a connection choice and sends only that grant to the authenticated accept action", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "grant", connectionName: "GitHub", login: "masked-octo", repositoryIds: ["1"] },
    ]);
    const accept = vi.fn(); const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} onAccept={accept} />);
    try {
      const button = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Authorize and continue")!;
      expect(button.disabled).toBe(true);
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(button.disabled).toBe(false);
      expect(replayLeaks("masked-octo", view.container)).toEqual({ rendered: true, recorded: false });
      await act(async () => button.click());
      expect(accept).toHaveBeenCalledExactlyOnceWith("grant");
    } finally { await view.cleanup(); }
  });
  it("offers connections that cover every selected private repository", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([
      { grantId: "one", connectionName: "First", login: "first", repositoryIds: ["1"] },
      { grantId: "both", connectionName: "Second", login: "second", repositoryIds: ["1", "2"] },
    ]);
    const view = await render(<ProjectGitConnectionChoice companyId="company" value="" onChange={vi.fn()} repositoryIds={["1", "2"]} />);
    try { expect([...view.container.querySelectorAll("option")].map(option => option.value)).toEqual(["", "both"]); }
    finally { await view.cleanup(); }
  });
  it("keeps a denied authorization actionable and does not claim the task resumed", async () => {
    vi.mocked(projectsApi.gitAuthorizationOptions).mockResolvedValue([{ grantId: "grant", connectionName: "GitHub", login: "octo" }]);
    const accept = vi.fn().mockRejectedValue(new Error("Select your own active connection"));
    const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} onAccept={accept} />);
    try {
      const select = view.container.querySelector("select")!;
      await act(async () => { select.value = "grant"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      const button = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Authorize and continue")!;
      await act(async () => button.click());
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Select your own");
      expect(button.disabled).toBe(false);
      expect(view.container.textContent).not.toContain("GitHub access authorized");
    } finally { await view.cleanup(); }
  });
  it("does not fetch personal connection choices for a reader who cannot approve", async () => {
    const view = await render(<ProjectGitAuthorizationRequestCard interaction={interaction} />);
    try { expect(projectsApi.gitAuthorizationOptions).not.toHaveBeenCalled(); expect(view.container.querySelector("select")).toBeNull(); }
    finally { await view.cleanup(); }
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { appearanceForPalette, type Agent } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { AgentAvatarField } from "./AgentAvatarField";
import { WorkTimelineChart } from "./timeline/WorkTimelineChart";

vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/PAP/timeline" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const assetId = "33333333-3333-4333-8333-333333333333";
const path = "/api/companies/company-1/agents/agent-1/avatar";
let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;

beforeEach(() => {
  fetchMock = vi.fn(async () => Response.json({ agentId: "agent-1" }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(customAvatarAssetId?: string, id = "agent-1", { status = "idle", blockedReason }: { status?: Agent["status"]; blockedReason?: string } = {}) {
  const onError = vi.fn();
  const appearance = { ...appearanceForPalette("deep-tide"), ...(customAvatarAssetId ? { customAvatarAssetId } : {}) };
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <AgentAvatarField agent={{ id, companyId: "company-1", name: "Codex Coder", urlKey: `${id}-key`, appearance, status }}
        blockedReason={blockedReason} onError={onError}>
        <span>avatar</span>
      </AgentAvatarField>
    </QueryClientProvider>,
  ));
  return onError;
}

async function selectFile(file: File) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

const sentBody = () => JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
const uploadButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Upload Codex Coder avatar image"]');
const removeButton = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Remove image");

it("uploads the selected file as base64 through the avatar endpoint and refreshes the agent", async () => {
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const onError = await render();
  await selectFile(new File([new Uint8Array([137, 80, 78, 71])], "face.png", { type: "image/png" }));
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.agents.detail("agent-1") }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.agents.detail("agent-1-key") });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.agents.list("company-1") });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(path);
  expect(fetchMock.mock.calls[0]![1]!.method).toBe("PUT");
  expect(sentBody()).toEqual({ imageBase64: btoa("\x89PNG") });
  expect(onError).toHaveBeenLastCalledWith(null);
});

it("refreshes the uploaded agent when the page switches agents mid-upload", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockReturnValue(new Promise<Response>(resolve => { respond = resolve; }));
  const invalidate = vi.spyOn(client, "invalidateQueries");
  await render();
  await selectFile(new File([new Uint8Array([137, 80, 78, 71])], "face.png", { type: "image/png" }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await render(undefined, "agent-2");
  await act(async () => respond(Response.json({ agentId: "agent-1" })));
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.agents.detail("agent-1") }));
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.agents.detail("agent-2") });
});

it("offers removal only when an image is set, and removal sends null", async () => {
  await render();
  expect(removeButton()).toBeUndefined();
  await render(assetId);
  await act(async () => removeButton()!.click());
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(fetchMock.mock.calls[0]![0]).toBe(path);
  expect(sentBody()).toEqual({ imageBase64: null });
});

it("reports a failed upload and leaves the control usable", async () => {
  fetchMock.mockResolvedValue(Response.json({ error: "Use a PNG, JPEG, or WebP image" }, { status: 422 }));
  const onError = await render();
  await selectFile(new File(["gif"], "face.gif", { type: "image/gif" }));
  await vi.waitFor(() => expect(onError).toHaveBeenLastCalledWith("Use a PNG, JPEG, or WebP image"));
  expect(uploadButton()!.disabled).toBe(false);
});

it("rejects an oversized file without uploading it", async () => {
  const onError = await render();
  await selectFile(new File([new Uint8Array(512 * 1024 + 1)], "big.png", { type: "image/png" }));
  await vi.waitFor(() => expect(onError).toHaveBeenLastCalledWith("Use an image of at most 512 KiB."));
  expect(fetchMock).not.toHaveBeenCalled();
});

it("refuses to change the avatar while configuration edits are unsaved, and says why", async () => {
  const blockedReason = "Save or discard your unsaved changes before you change the avatar.";
  const onError = await render(assetId, "agent-1", { blockedReason });
  const openPicker = vi.spyOn(container.querySelector<HTMLInputElement>('input[type="file"]')!, "click");
  await act(async () => uploadButton()!.click());
  await act(async () => removeButton()!.click());
  expect(openPicker).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenLastCalledWith(blockedReason);
  expect(uploadButton()!.title).toBe(blockedReason);
});

it("shows the new avatar on a timeline that is already open when the upload finishes", async () => {
  const actor = (customAvatarAssetId?: string) => ({ id: "agent:agent-1", type: "agent" as const, name: "Codex Coder",
    appearance: { ...appearanceForPalette("deep-tide"), ...(customAvatarAssetId ? { customAvatarAssetId } : {}) } });
  const timeline = vi.fn(async () => ({
    actors: [actor(timeline.mock.calls.length > 1 ? assetId : undefined)],
    spans: [{ actorId: "agent:agent-1", laneHint: null, runId: "run-1", issueId: "issue-1", issueIdentifier: null, issueTitle: null,
      start: "2026-07-02T09:00:00Z", end: "2026-07-02T10:00:00Z", status: "completed" as const }],
    events: [], edges: [],
    pagination: { limit: 200, offset: 0, totalIssues: 1, hasMore: false },
    window: { from: "2026-07-02T00:00:00Z", to: "2026-07-03T00:00:00Z", capped: false },
  }));
  const untouched = vi.fn(async () => ({ inbox: 3 }));
  const mentionsAgent = vi.fn(async () => [{ id: "run-1", agentId: "agent-1" }]);
  function OpenTimeline() {
    const { data } = useQuery({ queryKey: [...queryKeys.workTimeline("company-1"), "2026-07-02", "2026-07-02", null], queryFn: timeline });
    useQuery({ queryKey: queryKeys.sidebarBadges("company-1"), queryFn: untouched });
    useQuery({ queryKey: [...queryKeys.heartbeats("company-1", "agent-1"), "summary"], queryFn: mentionsAgent });
    return data ? <WorkTimelineChart zoom="hour" nowMs={Date.parse("2026-07-02T12:00:00Z")} data={data} /> : null;
  }
  const timelineContainer = document.createElement("div");
  const timelineRoot = createRoot(timelineContainer);
  const icon = () => timelineContainer.querySelector('image[data-testid="timeline-agent-icon"]')?.getAttribute("href");
  try {
    await act(async () => timelineRoot.render(<QueryClientProvider client={client}><OpenTimeline /></QueryClientProvider>));
    await vi.waitFor(() => expect(icon()).toMatch(/^\/api\/agent-avatars\//));
    await render();
    await selectFile(new File([new Uint8Array([137, 80, 78, 71])], "face.png", { type: "image/png" }));
    await vi.waitFor(() => expect(icon()).toMatch(new RegExp(`^/api/assets/${assetId}/content\\?size=\\d+$`)));
    expect(timeline).toHaveBeenCalledTimes(2);
    expect(untouched).toHaveBeenCalledTimes(1);
    expect(mentionsAgent).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => timelineRoot.unmount());
  }
});

it.each(["terminated", "pending_approval"] as const)("keeps the avatar read-only for %s agents", async (status) => {
  await render(assetId, "agent-1", { status });
  expect(container.textContent).toContain("avatar");
  expect(uploadButton()).toBeNull();
  expect(removeButton()).toBeUndefined();
  expect(container.querySelector('input[type="file"]')).toBeNull();
});

it("does not show a failed upload on another agent's page", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockReturnValue(new Promise<Response>(resolve => { respond = resolve; }));
  await render();
  await selectFile(new File([new Uint8Array([137, 80, 78, 71])], "face.png", { type: "image/png" }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  const otherPageError = await render(undefined, "agent-2");
  await act(async () => respond(Response.json({ error: "Use a PNG, JPEG, or WebP image" }, { status: 422 })));
  await vi.waitFor(() => expect(client.getMutationCache().getAll()[0]!.state.status).toBe("error"));
  expect(otherPageError).not.toHaveBeenCalled();
});

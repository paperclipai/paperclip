// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { appearanceForPalette } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { AgentAvatarField } from "./AgentAvatarField";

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

async function render(customAvatarAssetId?: string, id = "agent-1") {
  const onError = vi.fn();
  const appearance = { ...appearanceForPalette("deep-tide"), ...(customAvatarAssetId ? { customAvatarAssetId } : {}) };
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <AgentAvatarField agent={{ id, companyId: "company-1", name: "Codex Coder", urlKey: `${id}-key`, appearance }} onError={onError}>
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
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Upload Codex Coder avatar image"]')!.disabled).toBe(false);
});

it("rejects an oversized file without uploading it", async () => {
  const onError = await render();
  await selectFile(new File([new Uint8Array(512 * 1024 + 1)], "big.png", { type: "image/png" }));
  await vi.waitFor(() => expect(onError).toHaveBeenLastCalledWith("Use an image of at most 512 KiB."));
  expect(fetchMock).not.toHaveBeenCalled();
});

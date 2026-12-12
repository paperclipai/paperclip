// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PhotonPendingSenders } from "./PhotonPendingSenders";
import { chatEndpointsApi } from "@/api/chatEndpoints";

const pushToast = vi.fn();
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast }),
}));

vi.mock("@/lib/clipboard", () => ({
  copyTextToClipboard: vi.fn().mockResolvedValue(undefined),
}));

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("PhotonPendingSenders", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.restoreAllMocks();
    pushToast.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    client.clear();
    container.remove();
  });

  it("renders nothing when all senders are already linked", async () => {
    vi.spyOn(chatEndpointsApi, "listPrincipals").mockResolvedValue([
      {
        id: "link-1",
        principalId: "p-1",
        externalLabel: "+15550001111",
        status: "linked",
        paperclipUserId: "user-1",
        paperclipUserLabel: "Dotta",
        paperclipUserImage: null,
      },
    ] as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PhotonPendingSenders endpointId="ep-1" agentName="Chief" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(chatEndpointsApi.listPrincipals).toHaveBeenCalledWith("ep-1");
    expect(container.textContent).toBe("");
  });

  it("surfaces pending senders prominently and creates a confirmation link", async () => {
    vi.spyOn(chatEndpointsApi, "listPrincipals").mockResolvedValue([
      {
        id: "link-2",
        principalId: "p-2",
        externalLabel: "+15550002222",
        status: "pending",
        paperclipUserId: null,
        paperclipUserLabel: null,
        paperclipUserImage: null,
      },
    ] as never);
    vi.spyOn(chatEndpointsApi, "createLinkIntent").mockResolvedValue({
      confirmationUrl: "/chat-identity/confirm?token=abc123",
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PhotonPendingSenders endpointId="ep-1" agentName="Chief" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("1 sender waiting to link");
    expect(container.textContent).toContain("+15550002222");

    const createBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("Create confirmation link"),
    );
    expect(createBtn).toBeTruthy();

    await act(async () => {
      createBtn!.click();
    });
    await flush();

    expect(chatEndpointsApi.createLinkIntent).toHaveBeenCalledWith("ep-1", "p-2");
    expect(container.textContent).toContain("Confirm +15550002222");
    const openLink = [...container.querySelectorAll("a")].find(
      (a) => a.textContent?.includes("Open confirmation"),
    );
    expect(openLink?.getAttribute("href")).toContain("/chat-identity/confirm?token=abc123");
  });
});

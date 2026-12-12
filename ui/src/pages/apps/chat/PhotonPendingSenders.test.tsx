// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_VISIBLE_PENDING_SENDERS,
  PhotonPendingSenders,
} from "./PhotonPendingSenders";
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

  it("surfaces an inline error when loading pending senders fails", async () => {
    vi.spyOn(chatEndpointsApi, "listPrincipals").mockRejectedValue(
      new Error("Network unavailable"),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PhotonPendingSenders endpointId="ep-1" agentName="Chief" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("Network unavailable");
    expect(
      [...container.querySelectorAll("button")].some((btn) =>
        btn.textContent?.includes("Retry"),
      ),
    ).toBe(true);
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

  it("bounds rendered rows for large mixed sender lists while reporting the exact pending count", async () => {
    const principals = Array.from({ length: 300 }, (_, index) => ({
      id: `link-${index}`,
      principalId: `p-${index}`,
      externalLabel: `+1555000${String(index).padStart(4, "0")}`,
      status: index % 2 === 0 ? "pending" : index % 3 === 0 ? "revoked" : "linked",
      paperclipUserId: index % 2 === 0 ? null : `user-${index}`,
      paperclipUserLabel: index % 2 === 0 ? null : `User ${index}`,
      paperclipUserImage: null,
    }));
    vi.spyOn(chatEndpointsApi, "listPrincipals").mockResolvedValue(principals as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PhotonPendingSenders endpointId="ep-large" agentName="Chief" />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("150 senders waiting to link");
    const rows = container.querySelectorAll('[role="listitem"]');
    expect(rows.length).toBe(MAX_VISIBLE_PENDING_SENDERS);
    const actionButtons = [...container.querySelectorAll("button")].filter(
      (btn) => btn.textContent?.includes("Create confirmation link"),
    );
    expect(actionButtons.length).toBe(MAX_VISIBLE_PENDING_SENDERS);
    expect(container.textContent).toContain(
      `Showing first ${MAX_VISIBLE_PENDING_SENDERS} of 150 pending senders.`,
    );
  });
});

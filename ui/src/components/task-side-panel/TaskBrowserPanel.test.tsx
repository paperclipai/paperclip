// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskBrowser } from "@paperclipai/shared";
import { browserUseApi } from "@/api/browser-use";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskBrowserPanel } from "./TaskBrowserPanel";

vi.mock("@/api/browser-use", () => ({
  browserUseApi: {
    viewer: vi.fn(),
    presence: vi.fn(async () => ({ accepted: true })),
    control: vi.fn(async () => ({})),
    resize: vi.fn(async (_issueId, _browserId, request) => ({
      preset: request.preset,
      ...(request.preset === "fit"
        ? { width: request.width, height: request.height }
        : {}),
    })),
    releaseViewport: vi.fn(async () => ({})),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIVE_BROWSER: TaskBrowser = {
  id: "browser-1",
  sessionId: "session-1",
  issueId: "issue-1",
  status: "idle",
  runStatus: "completed",
  progress: null,
  costCents: 0,
  idleDeadline: null,
  expiresAt: null,
  error: null,
  createdAt: "2026-12-31T16:00:00Z",
};

function isInert(element: HTMLElement | null): boolean {
  if (!element) return false;
  return Boolean(element.inert || element.hasAttribute("inert"));
}

describe("TaskBrowserPanel focus guard", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(browserUseApi.viewer).mockResolvedValue({
      url: "https://live.browser-use.com/view/session-1",
      viewport: "fit",
      viewportState: { preset: "fit" },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLIFrameElement.prototype, "getClientRects").mockReturnValue([
      { width: 640, height: 800 },
    ] as unknown as DOMRectList);
    vi.spyOn(HTMLIFrameElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 640,
      height: 800,
    } as DOMRect);

    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderSplitPane({ active = true }: { active?: boolean } = {}) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <div data-testid="split-pane">
              <textarea aria-label="Send a message" placeholder="Send a message" />
              <TaskBrowserPanel
                issueId="issue-1"
                browser={LIVE_BROWSER}
                active={active}
              />
            </div>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const frame = host.querySelector<HTMLIFrameElement>(
      'iframe[title="Live Browser Use browser"]',
    );
    expect(frame).not.toBeNull();
    await act(async () => {
      frame!.dispatchEvent(new Event("load"));
    });
    const composer = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Send a message"]',
    )!;
    return {
      frame: frame!,
      viewport: frame!.parentElement as HTMLDivElement,
      composer,
    };
  }

  it("synchronously marks the browser iframe inert when clicking into the composer so it cannot steal focus back", async () => {
    const { frame, composer } = await renderSplitPane();
    expect(isInert(frame)).toBe(false);

    act(() => {
      frame.focus();
    });
    expect(document.activeElement).toBe(frame);

    act(() => {
      composer.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(isInert(frame)).toBe(true);
    expect(frame.className).toContain("pointer-events-none");

    act(() => {
      composer.focus();
    });
    expect(document.activeElement).toBe(composer);
    expect(isInert(frame)).toBe(true);
  });

  it("marks the browser iframe inert when focus moves to the composer via keyboard or programmatic focus", async () => {
    const { frame, composer } = await renderSplitPane();
    expect(isInert(frame)).toBe(false);

    act(() => {
      composer.focus();
    });

    expect(document.activeElement).toBe(composer);
    expect(isInert(frame)).toBe(true);
  });

  it("releases the focus guard and focuses the iframe when the user clicks back into the browser viewport", async () => {
    const { frame, viewport, composer } = await renderSplitPane();

    act(() => {
      composer.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      composer.focus();
    });
    expect(isInert(frame)).toBe(true);

    const focusSpy = vi.spyOn(frame, "focus");
    const pointerDownEvent = new Event("pointerdown", {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      viewport.dispatchEvent(pointerDownEvent);
    });

    expect(pointerDownEvent.defaultPrevented).toBe(true);
    expect(viewport.hasAttribute("tabindex")).toBe(false);
    expect(isInert(frame)).toBe(false);
    expect(frame.className).not.toContain("pointer-events-none");
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(frame);
  });

  it("releases the focus guard and focuses the iframe when tabbing into the browser viewport", async () => {
    const { frame, viewport, composer } = await renderSplitPane();

    act(() => {
      composer.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      composer.focus();
    });
    expect(isInert(frame)).toBe(true);
    expect(viewport.getAttribute("tabindex")).toBe("0");

    const focusSpy = vi.spyOn(frame, "focus");
    act(() => {
      viewport.focus();
    });

    expect(isInert(frame)).toBe(false);
    expect(viewport.hasAttribute("tabindex")).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(frame);
  });

  it("guards the iframe when interacting with TaskBrowserFooter controls and releases on viewport click", async () => {
    const { frame, viewport } = await renderSplitPane();
    const optionsButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Browser options"]',
    );
    expect(optionsButton).not.toBeNull();

    act(() => {
      optionsButton!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      optionsButton!.focus();
    });
    expect(isInert(frame)).toBe(true);

    act(() => {
      viewport.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(isInert(frame)).toBe(false);
  });

  it("keeps the iframe inert while the browser tab is inactive", async () => {
    const { frame } = await renderSplitPane({ active: false });
    expect(isInert(frame)).toBe(true);
  });

  it("starts guarded when the browser tab loads while the user is already focused in an external composer", async () => {
    const externalComposer = document.createElement("textarea");
    externalComposer.setAttribute("aria-label", "Existing composer");
    document.body.append(externalComposer);
    try {
      externalComposer.focus();
      expect(document.activeElement).toBe(externalComposer);

      const { frame } = await renderSplitPane();
      expect(isInert(frame)).toBe(true);
      expect(document.activeElement).toBe(externalComposer);
    } finally {
      externalComposer.remove();
    }
  });
});

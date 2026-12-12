// @vitest-environment jsdom

import { act as reactAct, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockMermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string) => ({
    svg: `<svg id="${id}" viewBox="0 0 240 120"><rect width="240" height="120" /><text x="20" y="60">Records Flow</text></svg>`,
  })),
}));

vi.mock("mermaid", () => ({
  default: mockMermaid,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function act(callback: () => void | Promise<void>) {
  await reactAct(callback);
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderMarkdownClient(
  markdown: string,
  props: Partial<ComponentProps<typeof MarkdownBody>> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MarkdownBody {...props}>{markdown}</MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  await flushMicrotasks();
  return container;
}

afterEach(async () => {
  if (root) {
    await act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  mockMermaid.initialize.mockClear();
  mockMermaid.render.mockClear();
});

describe("MermaidDiagramBlock gallery integration", () => {
  it("opens the rendered Mermaid SVG in ImageGalleryModal from a native button with zoom controls and replay privacy mask", async () => {
    const host = await renderMarkdownClient("```mermaid\ngraph TD\n  A[Start] --> B[End]\n```");

    const diagramTrigger = host.querySelector<HTMLButtonElement>('button[type="button"][aria-label="Expand Mermaid diagram"]');
    expect(diagramTrigger).not.toBeNull();
    expect(diagramTrigger?.innerHTML).toContain("Records Flow");
    expect(mockMermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ securityLevel: "strict" }),
    );

    await act(() => {
      diagramTrigger!.click();
    });

    const galleryDiagram = document.body.querySelector<HTMLElement>('[data-testid="mermaid-gallery-diagram"]');
    expect(galleryDiagram).not.toBeNull();
    expect(galleryDiagram?.innerHTML).toContain("Records Flow");
    for (const cls of ANALYTICS_MASK_CLASS.split(/\s+/)) {
      expect(galleryDiagram?.classList.contains(cls)).toBe(true);
    }

    // Verify zoom controls work inside the diagram gallery modal
    const zoomInBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
    const resetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label^="Reset zoom"]');
    expect(zoomInBtn).not.toBeNull();
    expect(resetBtn?.textContent).toBe("100%");

    await act(() => {
      zoomInBtn!.click();
    });
    expect(resetBtn?.textContent).toBe("125%");

    // Reset back to 100%, then verify double-clicking an SVG descendant shape zooms to 200%
    await act(() => {
      resetBtn!.click();
    });
    expect(resetBtn?.textContent).toBe("100%");

    const svgRect = galleryDiagram!.querySelector("rect");
    expect(svgRect).not.toBeNull();
    await act(() => {
      svgRect!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(resetBtn?.textContent).toBe("200%");

    // Close modal via Close button
    const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close gallery"]');
    await act(() => {
      closeBtn!.click();
    });
    expect(document.body.querySelector('[data-testid="mermaid-gallery-diagram"]')).toBeNull();
  });

  it("carries replayContent=work privacy class into the portaled gallery diagram", async () => {
    const host = await renderMarkdownClient("```mermaid\ngraph LR\n  X --> Y\n```", {
      replayContent: "work",
    });

    const diagramTrigger = host.querySelector<HTMLButtonElement>('button[type="button"][aria-label="Expand Mermaid diagram"]')!;
    await act(() => {
      diagramTrigger.click();
    });

    const galleryDiagram = document.body.querySelector<HTMLElement>('[data-testid="mermaid-gallery-diagram"]');
    expect(galleryDiagram).not.toBeNull();
    for (const cls of ANALYTICS_WORK_CONTENT_CLASS.split(/\s+/)) {
      expect(galleryDiagram?.classList.contains(cls)).toBe(true);
    }
    for (const cls of ANALYTICS_MASK_CLASS.split(/\s+/)) {
      expect(galleryDiagram?.classList.contains(cls)).toBe(false);
    }
  });

  it("stays non-interactive when Mermaid rendering fails", async () => {
    mockMermaid.render.mockRejectedValueOnce(new Error("Syntax error in diagram"));
    const host = await renderMarkdownClient("```mermaid\ninvalid >>>\n```");

    expect(host.querySelector('button[aria-label="Expand Mermaid diagram"]')).toBeNull();
    expect(host.textContent).toContain("Unable to render Mermaid diagram: Syntax error in diagram");
  });
});

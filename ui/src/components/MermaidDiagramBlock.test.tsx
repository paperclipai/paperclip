// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function renderMarkdownClient(markdown: string) {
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
          <MarkdownBody>{markdown}</MarkdownBody>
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
  it("opens the rendered Mermaid SVG in ImageGalleryModal on click with zoom and pan controls", async () => {
    const host = await renderMarkdownClient("```mermaid\ngraph TD\n  A[Start] --> B[End]\n```");

    const diagramTrigger = host.querySelector<HTMLElement>('[role="button"][aria-label="Expand Mermaid diagram"]');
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

    // Verify zoom controls work inside the diagram gallery modal
    const zoomInBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
    const resetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label^="Reset zoom"]');
    expect(zoomInBtn).not.toBeNull();
    expect(resetBtn?.textContent).toBe("100%");

    await act(() => {
      zoomInBtn!.click();
    });
    expect(resetBtn?.textContent).toBe("125%");

    // Close modal via Close button
    const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close gallery"]');
    await act(() => {
      closeBtn!.click();
    });
    expect(document.body.querySelector('[data-testid="mermaid-gallery-diagram"]')).toBeNull();
  });

  it("opens the diagram gallery via keyboard Enter and Space", async () => {
    const host = await renderMarkdownClient("```mermaid\ngraph LR\n  X --> Y\n```");

    const diagramTrigger = host.querySelector<HTMLElement>('[role="button"][aria-label="Expand Mermaid diagram"]')!;
    await act(() => {
      diagramTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="mermaid-gallery-diagram"]')).not.toBeNull();

    const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close gallery"]')!;
    await act(() => {
      closeBtn.click();
    });
    expect(document.body.querySelector('[data-testid="mermaid-gallery-diagram"]')).toBeNull();

    await act(() => {
      diagramTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="mermaid-gallery-diagram"]')).not.toBeNull();
  });

  it("stays non-interactive when Mermaid rendering fails", async () => {
    mockMermaid.render.mockRejectedValueOnce(new Error("Syntax error in diagram"));
    const host = await renderMarkdownClient("```mermaid\ninvalid >>>\n```");

    expect(host.querySelector('[role="button"][aria-label="Expand Mermaid diagram"]')).toBeNull();
    expect(host.textContent).toContain("Unable to render Mermaid diagram: Syntax error in diagram");
  });
});

// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageGalleryModal, type GalleryMediaItem } from "./ImageGalleryModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function act(callback: () => void | Promise<void>) {
  await reactAct(callback);
}

async function renderModal(node: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root!.render(node);
  });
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
  vi.restoreAllMocks();
});

const SAMPLE_ITEMS: GalleryMediaItem[] = [
  {
    id: "img-1",
    contentPath: "/api/attachments/1/content",
    contentType: "image/png",
    originalFilename: "first.png",
  },
  {
    id: "img-2",
    contentPath: "/api/attachments/2/content",
    contentType: "image/png",
    originalFilename: "second.png",
  },
];

function getZoomCanvas(): HTMLElement {
  const canvas = document.body.querySelector<HTMLElement>("[data-gallery-zoom-canvas]");
  expect(canvas).not.toBeNull();
  return canvas!;
}

function getZoomStage(): HTMLElement {
  const stage = document.body.querySelector<HTMLElement>("[data-gallery-zoom-stage]");
  expect(stage).not.toBeNull();
  return stage!;
}

function getResetButton(): HTMLButtonElement {
  const btn = document.body.querySelector<HTMLButtonElement>('button[aria-label^="Reset zoom"]');
  expect(btn).not.toBeNull();
  return btn!;
}

describe("ImageGalleryModal zoom & pan", () => {
  it("supports button and keyboard zoom in, zoom out, and reset", async () => {
    const onOpenChange = vi.fn();
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={onOpenChange}
      />,
    );

    const zoomInBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const zoomOutBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;

    expect(getResetButton().textContent).toBe("100%");

    await act(() => {
      zoomInBtn.click();
    });
    expect(getResetButton().textContent).toBe("125%");
    expect(getZoomCanvas().style.transform).toContain("scale(1.25)");

    await act(() => {
      zoomOutBtn.click();
    });
    expect(getResetButton().textContent).toBe("100%");

    await act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("125%");

    await act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("100%");
    expect(getZoomCanvas().style.transform).toBe("translate(0px, 0px) scale(1)");
  });

  it("zooms smoothly on wheel events and prevents default scrolling", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const stage = getZoomStage();
    const wheelIn = new WheelEvent("wheel", {
      deltaY: -120,
      clientX: 100,
      clientY: 100,
      bubbles: true,
      cancelable: true,
    });

    await act(() => {
      stage.dispatchEvent(wheelIn);
    });

    expect(wheelIn.defaultPrevented).toBe(true);
    const zoomedInPercent = Number.parseInt(getResetButton().textContent ?? "100", 10);
    expect(zoomedInPercent).toBeGreaterThan(100);

    const wheelOut = new WheelEvent("wheel", {
      deltaY: 200,
      clientX: 100,
      clientY: 100,
      bubbles: true,
      cancelable: true,
    });

    await act(() => {
      stage.dispatchEvent(wheelOut);
    });

    const zoomedOutPercent = Number.parseInt(getResetButton().textContent ?? "100", 10);
    expect(zoomedOutPercent).toBeLessThan(zoomedInPercent);
  });

  it("pans on pointer drag without dismissing the modal, while plain backdrop clicks still dismiss", async () => {
    const onOpenChange = vi.fn();
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={onOpenChange}
      />,
    );

    const stage = getZoomStage();

    // Drag pan across stage
    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 1,
        button: 0,
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }));
    });
    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 1,
        button: 0,
        clientX: 160,
        clientY: 140,
        bubbles: true,
      }));
    });
    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 1,
        button: 0,
        clientX: 160,
        clientY: 140,
        bubbles: true,
      }));
    });

    expect(getZoomCanvas().style.transform).toContain("translate(60px, 40px)");

    // Trailing click fired after drag must NOT dismiss the modal
    await act(() => {
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    // Subsequent plain click on empty stage backdrop DOES dismiss the modal
    await act(() => {
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("toggles between 100% and 200% zoom on double-click and resets when switching gallery items", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const canvas = getZoomCanvas();
    await act(() => {
      canvas.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("200%");

    // Switching to next item resets zoom and pan
    const nextBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Next item"]')!;
    await act(() => {
      nextBtn.click();
    });
    expect(getResetButton().textContent).toBe("100%");
    expect(getZoomCanvas().style.transform).toBe("translate(0px, 0px) scale(1)");

    // Double-click to zoom in, then double-click again to reset back to 100%
    await act(() => {
      getZoomCanvas().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("200%");

    await act(() => {
      getZoomCanvas().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("100%");
  });

  it("disables zoom controls for video and non-zoomable custom content", async () => {
    const videoItem: GalleryMediaItem = {
      id: "vid-1",
      contentPath: "/api/attachments/vid/content",
      contentType: "video/mp4",
      originalFilename: "demo.mp4",
    };

    await renderModal(
      <ImageGalleryModal
        items={[videoItem]}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    expect(document.body.querySelector('[aria-label="Zoom controls"]')).toBeNull();
    expect(document.body.querySelector("[data-gallery-zoom-stage]")).toBeNull();
  });
});

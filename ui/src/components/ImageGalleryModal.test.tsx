// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { saveGalleryAutoplayVideos } from "@/lib/gallery-autoplay";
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

beforeEach(() => {
  window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
  saveGalleryAutoplayVideos(true);
  window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
});

afterEach(async () => {
  if (root) {
    await act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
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

  it("does not capture pointer or dismiss on a plain click on the image, and gives the canvas full stage dimensions for tall images", async () => {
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
    const canvas = getZoomCanvas();
    const img = document.body.querySelector<HTMLImageElement>('img[alt="first.png"]')!;
    expect(img).not.toBeNull();

    // Definite stage dimensions so tall images resolve max-h-full without clipping
    expect(canvas.classList.contains("w-full")).toBe(true);
    expect(canvas.classList.contains("h-full")).toBe(true);

    const setPointerCapture = vi.fn();
    stage.setPointerCapture = setPointerCapture;

    // Plain click on the image (pointerdown -> pointerup -> click without dragging)
    await act(() => {
      img.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 1,
        button: 0,
        clientX: 120,
        clientY: 120,
        bubbles: true,
      }));
      img.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 1,
        button: 0,
        clientX: 120,
        clientY: 120,
        bubbles: true,
      }));
      img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(setPointerCapture).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("toggles between 100% and 200% zoom on double-click on content and resets when switching gallery items", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const img = document.body.querySelector<HTMLImageElement>('img[alt="first.png"]')!;
    await act(() => {
      img.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("200%");

    // Switching to next item resets zoom and pan
    const nextBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    await act(() => {
      nextBtn.click();
    });
    expect(getResetButton().textContent).toBe("100%");
    expect(getZoomCanvas().style.transform).toBe("translate(0px, 0px) scale(1)");

    // Double-click on the second image zooms in, then double-click again resets back to 100%
    const secondImg = document.body.querySelector<HTMLImageElement>('img[alt="second.png"]')!;
    await act(() => {
      secondImg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("200%");

    await act(() => {
      secondImg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getResetButton().textContent).toBe("100%");
  });

  it("disables zoom controls for video and non-zoomable custom content", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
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

  it("uses ?size=1600 preview thumbnails at zoom <= 1, switches to full-res at zoom > 1, and preserves original Open/Download links", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const img = document.body.querySelector<HTMLImageElement>('img[alt="first.png"]')!;
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content?size=1600");
    expect(img.getAttribute("decoding")).toBe("async");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      width: 1600,
      height: 1000,
      top: 0,
      left: 0,
      bottom: 1000,
      right: 1600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const openLink = document.body.querySelector<HTMLAnchorElement>('a[title="Open original"]')!;
    const downloadLink = document.body.querySelector<HTMLAnchorElement>('a[title="Download"]')!;
    expect(openLink.getAttribute("href")).toBe("/api/attachments/1/content");
    expect(downloadLink.getAttribute("href")).toBe("/api/attachments/1/content?download=1");

    // Zoom in (> 100%) switches preview image to full-resolution original URL while locking fitted base dimensions.
    const zoomInBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    await act(() => {
      zoomInBtn.click();
    });
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content");
    expect(img.style.width).toBe("1600px");
    expect(img.style.height).toBe("1000px");

    // Resetting zoom back to 100% returns to the ?size=1600 preview URL and clears the base size lock.
    await act(() => {
      getResetButton().click();
    });
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content?size=1600");
    expect(img.style.width).toBe("");
    expect(img.style.height).toBe("");

    // Zooming out to 80% then crossing above 100% via wheel divides out currentZoom so base size stays 1600x1000.
    const zoomOutBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    await act(() => {
      zoomOutBtn.click();
    });
    expect(getResetButton().textContent).toBe("80%");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      width: 1280,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1280,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const stage = getZoomStage();
    await act(() => {
      stage.dispatchEvent(new WheelEvent("wheel", {
        deltaY: -200,
        ctrlKey: true,
        clientX: 100,
        clientY: 100,
        bubbles: true,
        cancelable: true,
      }));
    });
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content");
    expect(img.style.width).toBe("1600px");
    expect(img.style.height).toBe("1000px");
  });

  it("supports two-finger pinch-to-zoom, full-res upgrade, smooth single-finger handoff, and does not dismiss on release", async () => {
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
    const img = document.body.querySelector<HTMLImageElement>('img[alt="first.png"]')!;

    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      width: 360,
      height: 240,
      top: 180,
      left: 20,
      bottom: 420,
      right: 380,
      x: 20,
      y: 180,
      toJSON: () => ({}),
    });

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        clientX: 150,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 2,
        pointerType: "touch",
        button: 0,
        clientX: 250,
        clientY: 300,
        bubbles: true,
      }));
    });

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 300,
        bubbles: true,
      }));
    });

    expect(getResetButton().textContent).toBe("200%");
    expect(getZoomCanvas().style.transform).toContain("scale(2)");
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content");
    expect(img.style.width).toBe("360px");
    expect(img.style.height).toBe("240px");

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 300,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 130,
        clientY: 320,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 130,
        clientY: 320,
        bubbles: true,
      }));
    });

    expect(getZoomCanvas().style.transform).toBe("translate(30px, 20px) scale(2)");

    await act(() => {
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 3,
        pointerType: "touch",
        button: 0,
        clientX: 100,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 4,
        pointerType: "touch",
        button: 0,
        clientX: 300,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 150,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 4,
        pointerType: "touch",
        clientX: 250,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 150,
        clientY: 300,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 4,
        pointerType: "touch",
        clientX: 250,
        clientY: 300,
        bubbles: true,
      }));
    });

    expect(getResetButton().textContent).toBe("100%");
    expect(img.getAttribute("src")).toBe("/api/attachments/1/content?size=1600");
  });

  it("preserves focal-point math for off-center moving pinches and re-baselines cleanly on three-finger handoff", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const stage = getZoomStage();
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        clientX: 210,
        clientY: 340,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 2,
        pointerType: "touch",
        button: 0,
        clientX: 310,
        clientY: 340,
        bubbles: true,
      }));
    });

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 190,
        clientY: 320,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 390,
        clientY: 320,
        bubbles: true,
      }));
    });

    expect(getZoomCanvas().style.transform).toBe("translate(-30px, -60px) scale(2)");

    await act(() => {
      stage.dispatchEvent(new PointerEvent("pointerdown", {
        pointerId: 3,
        pointerType: "touch",
        button: 0,
        clientX: 290,
        clientY: 320,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 190,
        clientY: 320,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 400,
        clientY: 335,
        bubbles: true,
      }));
      stage.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 300,
        clientY: 335,
        bubbles: true,
      }));
    });

    expect(getZoomCanvas().style.transform).toBe("translate(-20px, -45px) scale(2)");
  });

  it("prevents Safari gesturestart and gesturechange defaults on the zoom stage", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const stage = getZoomStage();
    const gestureStart = new Event("gesturestart", { bubbles: true, cancelable: true });
    const gestureChange = new Event("gesturechange", { bubbles: true, cancelable: true });

    await act(() => {
      stage.dispatchEvent(gestureStart);
      stage.dispatchEvent(gestureChange);
    });

    expect(gestureStart.defaultPrevented).toBe(true);
    expect(gestureChange.defaultPrevented).toBe(true);
  });

  it("keeps the top bar uncluttered by placing zoom controls in the bottom bar", async () => {
    await renderModal(
      <ImageGalleryModal
        items={SAMPLE_ITEMS}
        initialIndex={0}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const topBar = document.body.querySelector<HTMLElement>("[data-gallery-top-bar]");
    const bottomBar = document.body.querySelector<HTMLElement>("[data-gallery-bottom-bar]");
    expect(topBar).not.toBeNull();
    expect(bottomBar).not.toBeNull();

    expect(topBar!.querySelector('[aria-label="Zoom controls"]')).toBeNull();
    expect(bottomBar!.querySelector('[aria-label="Zoom controls"]')).not.toBeNull();

    const counter = topBar!.querySelector<HTMLElement>("[data-gallery-counter]");
    expect(counter).not.toBeNull();
    expect(counter!.textContent?.trim()).toBe("1 / 2");
    expect(counter!.classList.contains("whitespace-nowrap")).toBe(true);
    expect(counter!.classList.contains("shrink-0")).toBe(true);
  });
});

describe("ImageGalleryModal video autoplay & kebab menu", () => {
  const MIXED_ITEMS: GalleryMediaItem[] = [
    {
      id: "img-1",
      contentPath: "/api/attachments/1/content",
      contentType: "image/png",
      originalFilename: "first.png",
    },
    {
      id: "vid-1",
      contentPath: "/api/attachments/vid-1/content",
      contentType: "video/mp4",
      originalFilename: "demo-1.mp4",
    },
    {
      id: "vid-2",
      contentPath: "/api/attachments/vid-2/content",
      contentType: "video/mp4",
      originalFilename: "demo-2.mp4",
    },
  ];

  async function openGalleryOptionsMenu(): Promise<HTMLElement> {
    const trigger = document.body.querySelector<HTMLButtonElement>('button[aria-label="Gallery options"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
      trigger!.click();
      await Promise.resolve();
    });
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    return menu!;
  }

  it("autoplays videos on open and when navigating to video slides by arrow button or keyboard", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    await renderModal(
      <ImageGalleryModal
        items={MIXED_ITEMS}
        initialIndex={1}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const firstVideo = document.body.querySelector<HTMLVideoElement>("video");
    expect(firstVideo).not.toBeNull();
    expect(firstVideo!.muted).toBe(false);
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Navigate to next video via keyboard ArrowRight
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await Promise.resolve();
    });
    expect(playSpy).toHaveBeenCalledTimes(2);

    // Navigate to image (wraps to index 0) -> no extra play call
    const nextBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    await act(async () => {
      nextBtn.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector("video")).toBeNull();
    expect(playSpy).toHaveBeenCalledTimes(2);

    // Navigate from image back to video via Next button -> autoplays again
    await act(async () => {
      nextBtn.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector("video")).not.toBeNull();
    expect(playSpy).toHaveBeenCalledTimes(3);
  });

  it("falls back to muted playback when unmuted play() rejects with NotAllowedError", async () => {
    let callCount = 0;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
      }
      return Promise.resolve();
    });

    await renderModal(
      <ImageGalleryModal
        items={MIXED_ITEMS}
        initialIndex={1}
        open
        onOpenChange={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const video = document.body.querySelector<HTMLVideoElement>("video")!;
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(video.muted).toBe(true);
  });

  it("handles muted fallback rejection cleanly without unhandled errors and leaves controls ready", async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockRejectedValue(new DOMException("Playback blocked", "NotAllowedError"));

    await renderModal(
      <ImageGalleryModal
        items={MIXED_ITEMS}
        initialIndex={1}
        open
        onOpenChange={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const video = document.body.querySelector<HTMLVideoElement>("video")!;
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(video.muted).toBe(true);
    expect(video.controls).toBe(true);
  });

  it("does not retry muted playback on a stale video when play() rejects after navigation", async () => {
    let rejectFirstPlay!: (reason?: unknown) => void;
    const playedVideos: HTMLVideoElement[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLVideoElement) {
      playedVideos.push(this);
      if (playedVideos.length === 1) {
        return new Promise<void>((_, reject) => {
          rejectFirstPlay = reject;
        });
      }
      return Promise.resolve();
    });

    await renderModal(
      <ImageGalleryModal
        items={MIXED_ITEMS}
        initialIndex={1}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const firstVideo = document.body.querySelector<HTMLVideoElement>("video")!;
    expect(firstVideo).not.toBeNull();
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(playedVideos[0]).toBe(firstVideo);

    // Navigate away to the second video while the first video's play() is still pending
    const nextBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    await act(async () => {
      nextBtn.click();
      await Promise.resolve();
    });

    const secondVideo = document.body.querySelector<HTMLVideoElement>("video")!;
    expect(secondVideo).not.toBe(firstVideo);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(playedVideos[1]).toBe(secondVideo);

    // Reject the first video's pending play() with NotAllowedError after navigation
    await act(async () => {
      rejectFirstPlay(new DOMException("Autoplay blocked", "NotAllowedError"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(firstVideo.muted).toBe(false);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(playedVideos.filter((v) => v === firstVideo)).toHaveLength(1);
  });

  it("toggles and persists Autoplay videos via the header kebab menu without closing the modal", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const onOpenChange = vi.fn();

    await renderModal(
      <ImageGalleryModal
        items={MIXED_ITEMS}
        initialIndex={0}
        open
        onOpenChange={onOpenChange}
      />,
    );

    // Open kebab menu and verify Autoplay videos is checked by default
    const menu = await openGalleryOptionsMenu();
    const autoplayItem = menu.querySelector<HTMLElement>('[role="menuitemcheckbox"]');
    expect(autoplayItem).not.toBeNull();
    expect(autoplayItem!.textContent).toContain("Autoplay videos");
    expect(autoplayItem!.getAttribute("aria-checked")).toBe("true");

    // Turn off Autoplay videos
    await act(async () => {
      autoplayItem!.click();
      await Promise.resolve();
    });

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos)).toBe("false");

    // Navigate to video slide -> should NOT autoplay while disabled
    const nextBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    await act(async () => {
      nextBtn.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector("video")).not.toBeNull();
    expect(playSpy).not.toHaveBeenCalled();

    // Re-open kebab menu and turn Autoplay videos back on -> starts playback and persists "true"
    const reopenedMenu = await openGalleryOptionsMenu();
    const reopenedItem = reopenedMenu.querySelector<HTMLElement>('[role="menuitemcheckbox"]')!;
    expect(reopenedItem.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      reopenedItem.click();
      await Promise.resolve();
    });

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos)).toBe("true");
    expect(playSpy).toHaveBeenCalledTimes(1);
  });
});

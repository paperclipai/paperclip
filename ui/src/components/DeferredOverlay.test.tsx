// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredOverlay } from "./DeferredOverlay";

const captureBrowserExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../lib/sentry", () => ({
  captureBrowserException: (...args: unknown[]) => captureBrowserExceptionMock(...args),
}));

function OverlayBoom(): never {
  throw new Error("overlay exploded");
}

describe("DeferredOverlay", () => {
  let container: HTMLDivElement;
  let root: Root;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    // React logs caught render errors to console.error; silence the expected noise.
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    consoleErrorSpy.mockRestore();
    captureBrowserExceptionMock.mockClear();
  });

  it("reports an overlay failure with its boundary and component stack", () => {
    act(() => {
      root.render(
        <DeferredOverlay requested title="New task" onClose={() => {}}>
          <OverlayBoom />
        </DeferredOverlay>,
      );
    });

    expect(document.body.textContent).toContain("Couldn't open new task");
    expect(captureBrowserExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureBrowserExceptionMock).toHaveBeenCalledWith(expect.any(Error), {
      boundary: "overlay",
      componentStack: expect.stringContaining("OverlayBoom"),
    });
  });
});

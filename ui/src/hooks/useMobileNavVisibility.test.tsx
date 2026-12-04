// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMobileNavVisibility } from "./useMobileNavVisibility";

let visible: boolean | null = null;
function Host({ enabled = true }: { enabled?: boolean }) {
  visible = useMobileNavVisibility(enabled, "/PAP/issues/PAP-1");
  return null;
}

let root: Root;
let container: HTMLDivElement;
let frames: FrameRequestCallback[] = [];
let thread: HTMLDivElement;
let geometry: { scrollHeight: number; clientHeight: number; bottom: number };

function flushFrames() {
  const pending = frames;
  frames = [];
  act(() => pending.forEach((callback) => callback(0)));
}

/** Scroll the thread to `fromBottom` CSS pixels above its latest message. */
function scrollThread(fromBottom: number) {
  thread.scrollTop = geometry.scrollHeight - geometry.clientHeight - fromBottom;
  thread.dispatchEvent(new Event("scroll"));
  flushFrames();
}

/** Grow or shrink the thread viewport at its bottom edge, as the dock does. */
function resizeThread(clientHeight: number) {
  geometry.bottom += clientHeight - geometry.clientHeight;
  geometry.clientHeight = clientHeight;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const tokens = document.documentElement.style;
  tokens.setProperty("--mobile-nav-scroll-top-zone", "24px");
  tokens.setProperty("--mobile-nav-scroll-hide-distance", "32px");
  tokens.setProperty("--mobile-nav-scroll-show-distance", "16px");

  geometry = { scrollHeight: 4000, clientHeight: 500, bottom: 560 };
  thread = document.createElement("div");
  thread.setAttribute("data-mobile-chrome-scroll", "bottom");
  Object.defineProperty(thread, "scrollHeight", { configurable: true, get: () => geometry.scrollHeight });
  let scrollTop = 0;
  Object.defineProperty(thread, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
  Object.defineProperty(thread, "clientHeight", { configurable: true, get: () => geometry.clientHeight });
  thread.getBoundingClientRect = () => ({ bottom: geometry.bottom, top: geometry.bottom - geometry.clientHeight } as DOMRect);
  document.body.append(thread);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  thread.remove();
  document.documentElement.removeAttribute("style");
  document.body.querySelectorAll(".paperclip-app-shell").forEach((node) => node.remove());
  frames = [];
  visible = null;
  vi.unstubAllGlobals();
});

describe("useMobileNavVisibility with a bottom-anchored task thread", () => {
  it("tucks the chrome away when reading back from the latest message and restores it heading back", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    expect(visible).toBe(true);

    // Small drags near the latest message keep the composer reachable.
    scrollThread(20);
    scrollThread(50);
    expect(visible).toBe(true);
    scrollThread(60);
    expect(visible).toBe(false);

    // Keep reading older messages: the chrome stays out of the way.
    scrollThread(600);
    expect(visible).toBe(false);

    // A deliberate drag back toward the latest message reveals it.
    scrollThread(590);
    expect(visible).toBe(false);
    scrollThread(580);
    expect(visible).toBe(true);
  });

  it("returns the chrome when the reader reaches the latest message", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(false);
    scrollThread(300);
    scrollThread(320);
    scrollThread(10);
    expect(visible).toBe(true);
  });

  it("does not bounce back when tucking the composer away grows the thread viewport", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(80);
    expect(visible).toBe(false);

    // The dock and nav collapse: the viewport grows 150px at its bottom while
    // the reading position holds, so the newest text slides into view.
    const scrollTop = thread.scrollTop;
    resizeThread(650);
    thread.scrollTop = scrollTop;
    thread.dispatchEvent(new Event("scroll"));
    flushFrames();
    expect(visible).toBe(false);
  });

  it("keeps the composer on screen while the keyboard is open", () => {
    const shell = document.createElement("div");
    shell.className = "paperclip-app-shell";
    shell.dataset.keyboardOpen = "true";
    document.body.append(shell);
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(true);
  });

  it("ignores threads that did not opt in and stays visible on desktop", () => {
    thread.removeAttribute("data-mobile-chrome-scroll");
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(true);

    thread.setAttribute("data-mobile-chrome-scroll", "bottom");
    act(() => root.render(<Host enabled={false} />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(true);
  });
});

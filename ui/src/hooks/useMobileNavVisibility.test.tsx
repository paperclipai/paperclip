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

// The composer dock (50px) plus the nav offset padding (100px): how much the
// thread viewport grows at its bottom edge when the chrome tucks away.
const DOCK_HEIGHT = 50;
const NAV_PADDING = 100;
const VISIBLE_HEIGHT = 500;
const HIDDEN_HEIGHT = VISIBLE_HEIGHT + DOCK_HEIGHT + NAV_PADDING;

let root: Root;
let container: HTMLDivElement;
let frames: FrameRequestCallback[] = [];
let main: HTMLElement;
let thread: HTMLDivElement;
let geometry: { scrollHeight: number; clientHeight: number };
let rawScrollTop = 0;

function flushFrames() {
  const pending = frames;
  frames = [];
  act(() => pending.forEach((callback) => callback(0)));
}

const maxScrollTop = () => Math.max(0, geometry.scrollHeight - geometry.clientHeight);
const fromBottom = () => maxScrollTop() - thread.scrollTop;

function emitScroll() {
  thread.dispatchEvent(new Event("scroll"));
  flushFrames();
}

/** Scroll the thread to `distance` CSS pixels above its latest message. */
function scrollThread(distance: number) {
  thread.scrollTop = maxScrollTop() - distance;
  emitScroll();
}

/**
 * Apply the layout for the current chrome state, as the CSS does: hiding grows
 * the thread viewport at its bottom edge, and the browser clamps `scrollTop`
 * to the new maximum.
 */
function settleChrome() {
  geometry.clientHeight = visible ? VISIBLE_HEIGHT : HIDDEN_HEIGHT;
  main.style.paddingBottom = visible ? `${NAV_PADDING}px` : "0px";
  thread.scrollTop = rawScrollTop;
  emitScroll();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const tokens = document.documentElement.style;
  tokens.setProperty("--mobile-nav-scroll-top-zone", "24px");
  tokens.setProperty("--mobile-nav-scroll-hide-distance", "32px");
  tokens.setProperty("--mobile-nav-scroll-show-distance", "16px");

  geometry = { scrollHeight: 4000, clientHeight: VISIBLE_HEIGHT };
  rawScrollTop = 0;
  main = document.createElement("main");
  main.id = "main-content";
  main.style.paddingBottom = `${NAV_PADDING}px`;
  const shell = document.createElement("div");
  shell.dataset.testid = "task-chat-thread";
  thread = document.createElement("div");
  thread.setAttribute("data-mobile-chrome-scroll", "bottom");
  Object.defineProperty(thread, "scrollHeight", { configurable: true, get: () => geometry.scrollHeight });
  // Browsers clamp scrollTop to the live scroll range.
  Object.defineProperty(thread, "scrollTop", {
    configurable: true,
    get: () => Math.max(0, Math.min(rawScrollTop, maxScrollTop())),
    set: (value: number) => { rawScrollTop = Math.max(0, Math.min(value, maxScrollTop())); },
  });
  Object.defineProperty(thread, "clientHeight", { configurable: true, get: () => geometry.clientHeight });
  const dock = document.createElement("div");
  dock.dataset.testid = "task-chat-composer-dock";
  dock.getBoundingClientRect = () => ({ height: DOCK_HEIGHT } as DOMRect);
  shell.append(thread, dock);
  main.append(shell);
  document.body.append(main);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  main.remove();
  document.documentElement.removeAttribute("style");
  document.body.querySelectorAll(".paperclip-app-shell").forEach((node) => node.remove());
  frames = [];
  visible = null;
  vi.unstubAllGlobals();
});

describe("useMobileNavVisibility with a bottom-anchored task thread", () => {
  it("tucks the chrome away when reading back and keeps it hidden over text until reaching the latest message", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    expect(visible).toBe(true);

    // Reading within the space the chrome would free never hides it, so the
    // thread can never be clamped to the latest message by hiding.
    scrollThread(100);
    scrollThread(170);
    scrollThread(200);
    expect(visible).toBe(true);
    scrollThread(210);
    expect(visible).toBe(false);
    settleChrome();
    expect(visible).toBe(false);
    expect(fromBottom()).toBe(60);

    // Keep reading older messages: the chrome stays out of the way.
    scrollThread(600);
    expect(visible).toBe(false);

    // Scrolling back down mid-thread to read text never brings the bottom
    // chrome back up over the text.
    scrollThread(590);
    expect(visible).toBe(false);
    scrollThread(580);
    expect(visible).toBe(false);
    scrollThread(100);
    expect(visible).toBe(false);

    // Returning to the latest message (inside the resting bottom zone where
    // bottom padding clears the chrome) restores it cleanly.
    scrollThread(20);
    expect(visible).toBe(true);

    // The viewport shrinking back is not a swipe away from the latest message.
    settleChrome();
    expect(visible).toBe(true);
  });

  it("returns the chrome when the reader reaches the latest message", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(false);
    settleChrome();
    scrollThread(300);
    scrollThread(320);
    scrollThread(0);
    expect(visible).toBe(true);
  });

  it("never strands the chrome hidden at the latest message after a short drag", () => {
    act(() => root.render(<Host />));
    scrollThread(0);
    // A short drag up stays inside the space the chrome would free.
    scrollThread(40);
    scrollThread(120);
    expect(visible).toBe(true);

    // Just past that space the chrome hides; the larger viewport keeps the
    // reading position, and dragging to the latest message brings it back.
    scrollThread(190);
    expect(visible).toBe(true);
    scrollThread(210);
    expect(visible).toBe(false);
    settleChrome();
    expect(visible).toBe(false);
    expect(fromBottom()).toBeGreaterThan(0);
    scrollThread(0);
    expect(visible).toBe(true);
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

  it("shows the chrome when the keyboard opens and keeps it after the keyboard closes", async () => {
    const shell = document.createElement("div");
    shell.className = "paperclip-app-shell";
    document.body.append(shell);
    act(() => root.render(<Host />));
    scrollThread(0);
    scrollThread(400);
    expect(visible).toBe(false);
    settleChrome();

    await act(async () => { shell.dataset.keyboardOpen = "true"; });
    expect(visible).toBe(true);
    await act(async () => { delete shell.dataset.keyboardOpen; });
    settleChrome();
    scrollThread(fromBottom() + 10);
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

  it("hides and restores an overlaid dock without resizing the scroller or shifting scrollTop", () => {
    const dock = main.querySelector<HTMLElement>('[data-testid="task-chat-composer-dock"]')!;
    dock.style.position = "absolute";
    main.style.paddingBottom = "0px";

    act(() => root.render(<Host />));
    scrollThread(0);
    expect(visible).toBe(true);

    const initialClientHeight = thread.clientHeight;
    // With an overlaid dock and invariant padding, scrolling past topZone (24)
    // + hideDistance (32) hides the chrome without waiting for a layout growth
    // buffer or mutating scroller geometry.
    scrollThread(60);
    expect(visible).toBe(false);
    expect(thread.clientHeight).toBe(initialClientHeight);
    expect(fromBottom()).toBe(60);

    // Scrolling downward mid-thread keeps the chrome hidden so it never rises
    // over the text, and never mutates scroller geometry.
    scrollThread(40);
    expect(visible).toBe(false);
    expect(thread.clientHeight).toBe(initialClientHeight);
    expect(fromBottom()).toBe(40);

    // Reaching the latest message resting zone restores the chrome with zero
    // change to clientHeight or scroll position.
    scrollThread(20);
    expect(visible).toBe(true);
    expect(thread.clientHeight).toBe(initialClientHeight);
    expect(fromBottom()).toBe(20);
  });
});

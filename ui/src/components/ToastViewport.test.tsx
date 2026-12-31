// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DialogProvider, useDialogActions } from "../context/DialogContext";
import { ToastProvider, useToastActions, type ToastInput } from "../context/ToastContext";
import { ToastViewport } from "./ToastViewport";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0));
vi.stubGlobal("cancelAnimationFrame", clearTimeout);
function Notify({ toast }: { toast: ToastInput }) {
  const { pushToast } = useToastActions();
  useEffect(() => { pushToast(toast); }, [pushToast, toast]);
  return <ToastViewport />;
}
describe("notification avatars", () => {
  it.each(["user", "agent"] as const)("carries the %s identity through the provider to the viewport", (type) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ToastProvider><Notify toast={{ title: "Alex Example created a task", actor: { type, id: "actor-1", name: "Alex Example" } }} /></ToastProvider>));
      expect(container.textContent).toContain("Alex Example created a task");
      if (type === "user") expect(container.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("AE");
      else expect(container.querySelector('[data-slot="agent-avatar"] img')?.getAttribute("src")).toContain("/api/agent-avatars/");
    } finally { act(() => root.unmount()); }
  });

  it("places the agent avatar in the top-right slot when actorPosition is top-right", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <ToastProvider>
          <Notify
            toast={{
              title: "Coder",
              body: "Checking that now.",
              actor: { type: "agent", id: "agent-1", name: "Coder" },
              actorPosition: "top-right",
            }}
          />
        </ToastProvider>,
      ));
      const row = container.querySelector("li > div");
      expect(row).not.toBeNull();
      const children = Array.from(row!.children);
      expect(children).toHaveLength(2);
      expect(children[0].textContent).toContain("Coder");
      expect(children[0].textContent).toContain("Checking that now.");
      expect(children[0].querySelector('[data-slot="agent-avatar"]')).toBeNull();
      expect(children[1].querySelector('[data-slot="agent-avatar"] img')?.getAttribute("src")).toContain("/api/agent-avatars/");
      expect(children[1].querySelector('button[aria-label="Dismiss notification"]')).not.toBeNull();
    } finally { act(() => root.unmount()); }
  });

  it("matches the non-avatar leading slot width to the avatar slot so stacked toast text aligns", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    function StackedNotify() {
      const { pushToast } = useToastActions();
      useEffect(() => {
        pushToast({
          id: "status-toast",
          title: "Task moved to In Review",
          body: "PAP-42 · Align toast layout",
          tone: "info",
          action: { label: "View task", onClick: vi.fn() },
          ttlMs: 15000,
        });
        pushToast({
          id: "agent-toast",
          title: "Coder commented",
          body: "Updated the toast viewport alignment.",
          actor: { type: "agent", id: "agent-1", name: "Coder" },
          action: { label: "View task", onClick: vi.fn() },
          ttlMs: 15000,
        });
        pushToast({
          id: "user-toast",
          title: "Alex Example replied",
          body: "Looks good to me.",
          actor: { type: "user", id: "user-1", name: "Alex Example" },
          action: { label: "View task", onClick: vi.fn() },
          ttlMs: 15000,
        });
      }, [pushToast]);
      return <ToastViewport />;
    }
    try {
      act(() => root.render(
        <ToastProvider>
          <StackedNotify />
        </ToastProvider>,
      ));
      const items = Array.from(container.querySelectorAll("ol > li"));
      expect(items).toHaveLength(3);

      for (const item of items) {
        const row = item.querySelector(":scope > div");
        expect(row).not.toBeNull();
        const leading = row!.children[0] as HTMLElement | undefined;
        expect(leading?.getAttribute("data-slot")).toBe("toast-leading");
        const leadingClasses = leading!.className.split(/\s+/);
        expect(leadingClasses).toContain("w-6");
        expect(leadingClasses).toContain("shrink-0");
      }

      const statusToast = items.find((item) => item.textContent?.includes("Task moved to In Review"));
      expect(statusToast).not.toBeNull();
      const statusLeading = statusToast!.querySelector('[data-slot="toast-leading"]');
      expect(statusLeading).not.toBeNull();
      const statusLeadingClasses = statusLeading!.className.split(/\s+/);
      expect(statusLeadingClasses).toContain("flex");
      expect(statusLeadingClasses).toContain("h-5");
      expect(statusLeadingClasses).toContain("items-center");
      expect(statusLeadingClasses).toContain("justify-center");
      const dot = statusLeading!.querySelector("span.rounded-full");
      expect(dot).not.toBeNull();
      expect(dot!.className.split(/\s+/)).toEqual(expect.arrayContaining(["h-2", "w-2", "rounded-full"]));
    } finally { act(() => root.unmount()); }
  });
});
describe("toast session replay", () => {
  it("masks both the title and the body", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ToastProvider><Notify toast={{ title: "Default set to ops@globex.com", body: "Globex workspace connected" }} /></ToastProvider>));
      expect(replayLeaks("ops@globex.com", container)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Globex workspace connected", container)).toEqual({ rendered: true, recorded: false });
    } finally { act(() => root.unmount()); }
  });
});

describe("toast markdown rendering", () => {
  it("renders markdown formatting, links, headings, lists, code blocks, and inert image references when bodyFormat is markdown", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <ToastProvider>
          <Notify
            toast={{
              title: "Alex Example",
              body: "## Ready **for review**\nSee [the plan](/plan), [docs](https://example.com/docs), and [record](/PAP/records/item/r1).\n\n- Check `pnpm verify`\n- ~~Old item~~ *updated*\n\n```ts\nconst ok = true;\n```\n\n![Preview](https://example.com/preview.png)",
              bodyFormat: "markdown",
            }}
          />
        </ToastProvider>,
      ));

      expect(Array.from(container.querySelectorAll("strong")).map((el) => el.textContent)).toEqual(["for review"]);
      expect(Array.from(container.querySelectorAll("code")).map((el) => el.textContent)).toEqual([
        "pnpm verify",
        "const ok = true;\n",
      ]);
      expect(container.querySelector(".paperclip-markdown-codeblock-actions")).toBeNull();
      expect(container.querySelector("h2")?.textContent).toBe("Ready for review");
      expect(container.querySelector("del")?.textContent).toBe("Old item");
      expect(container.querySelector("em")?.textContent).toBe("updated");
      expect(container.querySelectorAll("ul li")).toHaveLength(2);

      const links = Array.from(container.querySelectorAll("a"));
      expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
        ["the plan", "/plan"],
        ["docs", "https://example.com/docs"],
        ["record", "/PAP/records/item/r1"],
      ]);
      expect(links[1]?.getAttribute("target")).toBe("_blank");

      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-markdown-image-reference]")?.textContent).toContain("Image: Preview");
    } finally {
      act(() => root.unmount());
    }
  });

  it("wraps markdown tables in a horizontally scrollable container", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <ToastProvider>
          <Notify
            toast={{
              title: "Report",
              body: "| Col A | Col B | Col C |\n| --- | --- | --- |\n| one | two | three |",
              bodyFormat: "markdown",
            }}
          />
        </ToastProvider>,
      ));

      const scrollWrapper = container.querySelector(".paperclip-markdown-table-scroll");
      expect(scrollWrapper).not.toBeNull();
      expect(scrollWrapper?.className).toContain("overflow-x-auto");
      expect(scrollWrapper?.querySelector("table")).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps /api attachment links as native anchors and preserves table scroll DOM nodes across sibling toast updates", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let pushRef: ((toast: ToastInput) => string | null) | null = null;
    function Harness() {
      const { pushToast } = useToastActions();
      pushRef = pushToast;
      return <ToastViewport />;
    }
    try {
      act(() => root.render(<ToastProvider><Harness /></ToastProvider>));
      act(() => {
        pushRef?.({
          title: "Files",
          body: "Download [report.pdf](/api/attachments/att-1/content)\n\n| A | B |\n| - | - |\n| 1 | 2 |",
          bodyFormat: "markdown",
          ttlMs: 0,
        });
      });

      const link = container.querySelector("a");
      expect(link?.getAttribute("href")).toBe("/api/attachments/att-1/content");
      const scrollWrapperBefore = container.querySelector(".paperclip-markdown-table-scroll");
      expect(scrollWrapperBefore).not.toBeNull();

      act(() => {
        pushRef?.({ title: "Second toast", body: "Ping", ttlMs: 0 });
      });

      const scrollWrapperAfter = container.querySelector(".paperclip-markdown-table-scroll");
      expect(scrollWrapperAfter).toBe(scrollWrapperBefore);
    } finally {
      act(() => root.unmount());
    }
  });

  it("preserves literal markdown characters in toast titles and plain-text toasts", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <ToastProvider>
          <Notify
            toast={{
              title: "Fix [UI](https://evil.example) *regression* in `toast`",
              body: "Keep [label](https://example.com), **stars**, and `backticks` literal",
            }}
          />
        </ToastProvider>,
      ));

      expect(container.querySelector("a")).toBeNull();
      expect(container.querySelector("strong")).toBeNull();
      expect(container.querySelector("em")).toBeNull();
      expect(container.querySelector("code")).toBeNull();
      expect(container.textContent).toContain("Fix [UI](https://evil.example) *regression* in `toast`");
      expect(container.textContent).toContain("Keep [label](https://example.com), **stars**, and `backticks` literal");
    } finally {
      act(() => root.unmount());
    }
  });

  it("neutralizes unsafe markdown link protocols and preserves session replay masking", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(
        <ToastProvider>
          <Notify
            toast={{
              title: "Secret title",
              body: "Check [bad link](javascript:alert(1)) for **secret-body**",
              bodyFormat: "markdown",
            }}
          />
        </ToastProvider>,
      ));

      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toContain("bad link");
      expect(replayLeaks("Secret title", container)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("secret-body", container)).toEqual({ rendered: true, recorded: false });
    } finally {
      act(() => root.unmount());
    }
  });
});

describe("mobile bottom nav clearance and viewport fit", () => {
  it("lifts toasts above MobileBottomNav on mobile and constrains width inside narrow viewports", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ToastProvider><Notify toast={{ title: "Saved", body: "Ready" }} /></ToastProvider>));
      const aside = container.querySelector("aside");
      expect(aside).not.toBeNull();
      const classes = aside!.className.split(/\s+/);
      expect(classes).toContain("inset-x-3");
      expect(classes).toContain("sm:inset-x-auto");
      expect(classes).toContain("sm:left-3");
      expect(classes).toContain("sm:w-full");
      expect(classes).toContain("bottom-(--mobile-nav-overlay-bottom)");
      expect(classes).toContain("md:bottom-3");
      expect(classes).not.toContain("w-full");
    } finally { act(() => root.unmount()); }
  });
});

describe("onboarding toast suppression", () => {
  it("hides toasts on /onboarding until the onboarding route overlay is dismissed", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let dismissRoute!: () => void;
    function Controls() {
      const { setOnboardingRouteDismissed } = useDialogActions();
      dismissRoute = () => setOnboardingRouteDismissed(true);
      return null;
    }
    try {
      act(() => root.render(
        <MemoryRouter initialEntries={["/PAP/onboarding"]}>
          <DialogProvider>
            <ToastProvider>
              <Controls />
              <Notify toast={{ title: "Ava is ready", tone: "success" }} />
            </ToastProvider>
          </DialogProvider>
        </MemoryRouter>,
      ));
      expect(container.querySelector("aside")).toBeNull();
      act(() => dismissRoute());
      expect(container.textContent).toContain("Ava is ready");
    } finally { act(() => root.unmount()); }
  });

  it("hides toasts while the onboarding modal is open on another route", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let openModal!: () => void;
    let closeModal!: () => void;
    function Controls() {
      const { openOnboarding, closeOnboarding } = useDialogActions();
      openModal = () => openOnboarding();
      closeModal = () => closeOnboarding();
      return null;
    }
    try {
      act(() => root.render(
        <MemoryRouter initialEntries={["/PAP/dashboard"]}>
          <DialogProvider>
            <ToastProvider>
              <Controls />
              <Notify toast={{ title: "Ava is ready", tone: "success" }} />
            </ToastProvider>
          </DialogProvider>
        </MemoryRouter>,
      ));
      expect(container.textContent).toContain("Ava is ready");
      act(() => openModal());
      expect(container.querySelector("aside")).toBeNull();
      act(() => closeModal());
      expect(container.textContent).toContain("Ava is ready");
    } finally { act(() => root.unmount()); }
  });
});

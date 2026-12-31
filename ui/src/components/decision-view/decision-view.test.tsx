// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestDecisionViewInteraction } from "@paperclipai/shared";
import {
  createDecisionViewHost,
  DECISION_VIEW_DRAFT_NOTIFICATION,
  DECISION_VIEW_KIT_CSS,
  decisionViewCsp,
  decisionViewDocument,
  parseDecisionViewDraft,
} from "./decision-view-host";
import { DecisionViewCard } from "./DecisionViewCard";
import { TaskChatComposerTakeoverActionsContext } from "../task-chat/TaskChatComposerTakeoverContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_INTERACTION: RequestDecisionViewInteraction = {
  id: "dv-1",
  companyId: "company-1",
  issueId: "issue-1",
  kind: "request_decision_view",
  title: "Review Wave 1 copy",
  status: "pending",
  continuationPolicy: "wake_assignee",
  resolverPolicy: "human_only",
  requestedResolverPolicy: "human_only",
  effectiveResolverPolicy: "human_only",
  resolverPolicyProvenance: "explicit",
  effectiveResolverPolicySource: "requested",
  legacyResolverPolicyAliases: { requested: null, effective: null },
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
  payload: {
    version: 1,
    prompt: "Review and submit tweaks.",
    html: "<div>Decision view body</div>",
    data: { items: ["blog", "x"] },
    requireDraft: true,
  },
  result: null,
};

describe("decision-view-host security & protocol invariants", () => {
  it("enforces a strict, network-free CSP", () => {
    const csp = decisionViewCsp();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("img-src data: blob:");
  });

  it("injects CSP, navigation guard, and safe JSON-escaped bridge before agent markup", () => {
    const doc = decisionViewDocument("<p>Agent UI</p>", {
      data: { tricky: "</script><script>alert(1)</script>" },
      media: {},
      readOnly: false,
      initialDraft: null,
      resolvedValue: null,
      theme: "dark",
      displayMode: "inline",
      styleVariables: {},
    });

    expect(doc).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    expect(doc).toContain("ui/open-link");
    expect(doc).toContain("paperclip/decision-draft");
    // Escaped so untrusted data cannot break out of inline script
    expect(doc).not.toContain("</script><script>alert(1)");
    expect(doc).toContain("\\u003c/script\\u003e");
    expect(doc.indexOf("ui/open-link")).toBeLessThan(doc.indexOf("<p>Agent UI</p>"));
  });

  it("pre-injects the Paperclip .pv-* CSS micro-kit and live theme tokens before agent HTML", () => {
    const doc = decisionViewDocument('<div class="pv-root">Clean</div>', {
      data: {},
      media: {},
      readOnly: false,
      initialDraft: null,
      resolvedValue: null,
      theme: "light",
      displayMode: "inline",
      styleVariables: {
        "--color-background-primary": "#ffffff",
        "--color-text-primary": "#18181b",
        "--color-success": "#16a34a",
        "--color-warning": "#cc7a00",
        "--color-destructive": "#dc2626",
        "--font-mono": '"Paper Mono", monospace',
      },
    });

    expect(doc).toContain("<style>" + DECISION_VIEW_KIT_CSS + "</style>");
    expect(doc).toContain(".pv-root");
    expect(doc).toContain(".pv-tabs");
    expect(doc).toContain(".pv-seg");
    expect(doc).toContain(".pv-prose");
    expect(doc).toContain(".pv-slider");
    expect(doc).toContain(".pv-diff");
    expect(doc).toContain(".pv-mono");
    expect(doc).toContain('"--color-success":"#16a34a"');
    expect(doc).toContain('"theme":"light"');
    expect(doc).toContain("@media(pointer:coarse)");
    // Unconditional overflow-x:hidden must not be on html,body so wide legacy tables remain scrollable
    expect(doc).not.toMatch(/html,body\{[^}]*overflow-x:\s*hidden/);
    expect(doc.indexOf(".pv-root")).toBeLessThan(doc.indexOf('<div class="pv-root">Clean</div>'));
  });

  it("disconnects MutationObserver during autoGrowProse so idle views with textareas do not loop", () => {
    const doc = decisionViewDocument('<div class="pv-root"><textarea class="pv-prose"></textarea></div>', {
      data: {},
      media: {},
      readOnly: false,
      initialDraft: null,
      resolvedValue: null,
      theme: "dark",
      displayMode: "inline",
      styleVariables: {},
    });

    // Extract the bridge script and verify it disconnects + drains MutationObserver around style writes
    expect(doc).toContain("if(mo)mo.disconnect()");
    expect(doc).toContain("mo.takeRecords()");

    // Execute the extracted bridge against a mock DOM with a textarea.pv-prose and confirm rAF settles
    const scriptMatches = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const bridgeCode = scriptMatches[1]?.[1] ?? "";
    expect(bridgeCode).toContain("autoGrowProse");

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origMo = window.MutationObserver;
    let observeCalls = 0;
    let disconnectCalls = 0;
    let moCallback: MutationCallback | null = null;
    class FakeMO {
      constructor(cb: MutationCallback) {
        moCallback = cb;
      }
      observe() {
        observeCalls += 1;
      }
      disconnect() {
        disconnectCalls += 1;
      }
      takeRecords() {
        return [];
      }
    }
    const ta = document.createElement("textarea");
    ta.className = "pv-prose";
    document.body.appendChild(ta);

    try {
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }) as typeof window.requestAnimationFrame;
      window.MutationObserver = FakeMO as unknown as typeof MutationObserver;

      const origProp = Object.getOwnPropertyDescriptor(window, "paperclip");
      const sandboxFn = new Function(bridgeCode.replace('Object.defineProperty(window,"paperclip"', 'Object.defineProperty({},"paperclip"'));
      sandboxFn();
      window.dispatchEvent(new Event("DOMContentLoaded"));

      // Run queued animation frame — should disconnect MO, resize textarea once, re-observe, and NOT queue another frame
      expect(rafQueue.length).toBe(1);
      const cb = rafQueue.shift()!;
      cb(16);
      expect(disconnectCalls).toBe(1);
      expect(observeCalls).toBe(2);
      expect(rafQueue.length).toBe(0);
      expect(moCallback).toBeTypeOf("function");
      if (origProp) Object.defineProperty(window, "paperclip", origProp);
    } finally {
      ta.remove();
      window.requestAnimationFrame = origRaf;
      window.MutationObserver = origMo;
    }
  });

  it("completes handshake, forwards valid drafts, and blocks drafts when readOnly", () => {
    const posted: unknown[] = [];
    const onDraftChange = vi.fn();
    const openLink = vi.fn();
    const onSizeChanged = vi.fn();

    const host = createDecisionViewHost({
      post: (msg) => posted.push(msg),
      hostContext: () => ({
        theme: "dark",
        displayMode: "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions: { maxHeight: 640 },
        locale: "en-US",
        timeZone: "UTC",
        platform: "web",
      }),
      readOnly: false,
      openLink,
      onSizeChanged,
      onDraftChange,
    });

    host.receive({ jsonrpc: "2.0", id: "dv-init", method: "ui/initialize", params: {} });
    expect(posted).toHaveLength(1);
    host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    expect(host.initialized).toBe(true);

    host.receive({
      jsonrpc: "2.0",
      method: DECISION_VIEW_DRAFT_NOTIFICATION,
      params: { value: { approved: ["blog"] }, summary: "Approve blog", valid: true },
    });
    expect(onDraftChange).toHaveBeenCalledWith({
      value: { approved: ["blog"] },
      summary: "Approve blog",
      valid: true,
    });

    // Reject javascript: links
    host.receive({
      jsonrpc: "2.0",
      id: "link-1",
      method: "ui/open-link",
      params: { url: "javascript:alert(1)" },
    });
    expect(openLink).not.toHaveBeenCalled();

    // Settled / read-only host must ignore drafts
    const roDraft = vi.fn();
    const roHost = createDecisionViewHost({
      post: () => {},
      hostContext: () => ({
        theme: "dark",
        displayMode: "inline",
        availableDisplayModes: ["inline"],
        containerDimensions: { maxHeight: 640 },
        locale: "en-US",
        timeZone: "UTC",
        platform: "web",
      }),
      readOnly: true,
      openLink: () => {},
      onSizeChanged: () => {},
      onDraftChange: roDraft,
    });
    roHost.receive({
      jsonrpc: "2.0",
      method: DECISION_VIEW_DRAFT_NOTIFICATION,
      params: { value: { hack: true }, summary: "Should be ignored", valid: true },
    });
    expect(roDraft).not.toHaveBeenCalled();
  });

  it("rejects oversized drafts in parseDecisionViewDraft", () => {
    expect(parseDecisionViewDraft({ value: { ok: true }, summary: "Looks good" })).toEqual({
      value: { ok: true },
      summary: "Looks good",
      valid: true,
    });
    expect(parseDecisionViewDraft({ value: { big: "x".repeat(200_000) }, summary: "Too big" })).toBeNull();
  });
});

describe("DecisionViewCard trusted host commit boundary", () => {
  let container: HTMLDivElement;
  let root: Root;
  const origNav = (window as { navigation?: unknown }).navigation;

  beforeEach(() => {
    (window as { navigation?: unknown }).navigation = { addEventListener: () => {} };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    (window as { navigation?: unknown }).navigation = origNav;
  });

  it("renders opaque-origin sandbox iframe without allow-same-origin and requires trusted Submit click", async () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <DecisionViewCard
          interaction={BASE_INTERACTION}
          onSubmitDecision={onSubmit}
          onCancelDecision={onCancel}
        />,
      );
    });

    const iframe = container.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    const submitBtn = container.querySelector('button[data-testid="decision-view-submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Simulate guest posting a live draft message from the iframe's contentWindow
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            jsonrpc: "2.0",
            method: DECISION_VIEW_DRAFT_NOTIFICATION,
            params: {
              value: { approved: ["blog"], revised: ["x"] },
              summary: "Approve blog · Revise x",
              valid: true,
            },
          },
        }),
      );
    });

    // Iframe message must NEVER auto-submit
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="decision-view-summary"]')?.textContent).toBe(
      "Approve blog · Revise x",
    );
    expect(submitBtn.disabled).toBe(false);

    // Clicking Paperclip's trusted Submit button commits the structured draft
    await act(async () => {
      submitBtn.click();
    });
    expect(onSubmit).toHaveBeenCalledWith(BASE_INTERACTION, {
      value: { approved: ["blog"], revised: ["x"] },
      summary: "Approve blog · Revise x",
    });
  });

  it("invalidates prior draft and blocks Submit when a later draft exceeds size bounds", async () => {
    const onSubmit = vi.fn();

    await act(async () => {
      root.render(
        <DecisionViewCard
          interaction={BASE_INTERACTION}
          onSubmitDecision={onSubmit}
        />,
      );
    });

    const iframe = container.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
    const submitBtn = container.querySelector('button[data-testid="decision-view-submit"]') as HTMLButtonElement;

    // First emit a valid draft
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            jsonrpc: "2.0",
            method: DECISION_VIEW_DRAFT_NOTIFICATION,
            params: { value: { v: 1 }, summary: "Valid v1", valid: true },
          },
        }),
      );
    });
    expect(submitBtn.disabled).toBe(false);

    // Then emit an oversized draft — Submit must disable and show an error rather than saving v1
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            jsonrpc: "2.0",
            method: DECISION_VIEW_DRAFT_NOTIFICATION,
            params: { value: { big: "x".repeat(200_000) }, summary: "Oversized v2", valid: true },
          },
        }),
      );
    });
    expect(submitBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="decision-view-error"]')?.textContent).toContain("size limit");
  });

  it("renders settled read-only state with summary and collapsible frozen view", async () => {
    const settled: RequestDecisionViewInteraction = {
      ...BASE_INTERACTION,
      status: "answered",
      result: {
        version: 1,
        outcome: "submitted",
        summary: "Approve 4 deliverables · Revise X Thread",
        value: { approved: ["blog"] },
      },
    };

    await act(async () => {
      root.render(<DecisionViewCard interaction={settled} />);
    });

    expect(container.querySelector('[data-testid="decision-view-resolved-summary"]')?.textContent).toBe(
      "Approve 4 deliverables · Revise X Thread",
    );
    // Collapsed by default in historical threads
    expect(container.querySelector('iframe[data-testid="decision-view-frame"]')).toBeNull();

    const toggle = container.querySelector('[data-testid="decision-view-toggle-resolved"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });

    const iframe = container.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();
    expect(iframe.getAttribute("data-readonly")).toBe("true");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("expands to fullscreen dialog preserving draft state and exits cleanly back to inline", async () => {
    await act(async () => {
      root.render(
        <DecisionViewCard
          interaction={BASE_INTERACTION}
          onSubmitDecision={() => {}}
          onCancelDecision={() => {}}
        />,
      );
    });

    const inlineIframe = container.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
    expect(inlineIframe.getAttribute("data-display-mode")).toBe("inline");

    // Emit a draft before expanding
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: inlineIframe.contentWindow,
          data: {
            jsonrpc: "2.0",
            method: DECISION_VIEW_DRAFT_NOTIFICATION,
            params: { value: { picked: "blog" }, summary: "Picked blog", valid: true },
          },
        }),
      );
    });

    const expandBtn = container.querySelector('button[data-testid="decision-view-expand"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      expandBtn.click();
    });

    const dialog = document.querySelector('[data-testid="decision-view-fullscreen"]');
    expect(dialog).toBeTruthy();
    const fsIframe = dialog?.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
    expect(fsIframe).toBeTruthy();
    expect(fsIframe.getAttribute("data-display-mode")).toBe("fullscreen");
    expect(dialog?.querySelector('[data-testid="decision-view-summary"]')?.textContent).toBe("Picked blog");

    const exitBtn = dialog?.querySelector('button[data-testid="decision-view-exit-fullscreen"]') as HTMLButtonElement;
    await act(async () => {
      exitBtn.click();
    });

    expect(document.querySelector('[data-testid="decision-view-fullscreen"]')).toBeNull();
    expect(container.querySelector('iframe[data-testid="decision-view-frame"]')?.getAttribute("data-display-mode")).toBe("inline");
  });

  it("flattens nested chrome, portals Expand into takeover controls, and flex-sizes frame in takeover mode", async () => {
    const controlsSlot = document.createElement("div");
    controlsSlot.setAttribute("data-testid", "mock-takeover-controls");
    document.body.appendChild(controlsSlot);

    try {
      await act(async () => {
        root.render(
          <TaskChatComposerTakeoverActionsContext.Provider
            value={{
              mobile: false,
              skipButton: null,
              dismiss: vi.fn(),
              headerSlot: null,
              controlsSlot,
              setHeaderClaimed: vi.fn(),
              fieldSlot: null,
              setField: vi.fn(),
              focusMessage: vi.fn(),
            }}
          >
            <DecisionViewCard
              interaction={BASE_INTERACTION}
              presentation="takeover"
              onSubmitDecision={() => {}}
              onCancelDecision={() => {}}
            />
          </TaskChatComposerTakeoverActionsContext.Provider>,
        );
      });

      const card = container.querySelector('[data-testid="decision-view-card"]') as HTMLElement;
      expect(card).toBeTruthy();
      expect(card.getAttribute("data-presentation")).toBe("takeover");
      // No duplicate inner title heading or nested bordered card chrome
      expect(card.querySelector("h3")).toBeNull();
      expect(card.className).not.toContain("border-border");
      expect(card.className).toContain("min-h-0");

      // Expand button is portaled into the outer takeover header controls slot
      const expandBtn = controlsSlot.querySelector('button[data-testid="decision-view-expand"]') as HTMLButtonElement;
      expect(expandBtn).toBeTruthy();
      expect(expandBtn.textContent).toContain("Expand");

      // Frame accepts reported heights above 640px so flex container dictates its viewport ceiling
      const iframe = container.querySelector('iframe[data-testid="decision-view-frame"]') as HTMLIFrameElement;
      expect(iframe.className).toContain("min-h-0");
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: {
              jsonrpc: "2.0",
              method: "ui/notifications/size-changed",
              params: { height: 920 },
            },
          }),
        );
      });
      expect(iframe.style.height).toBe("920px");

      // Trusted footer stays shrink-0 pinned at the bottom, and bounds long summary/prompt text
      const footer = container.querySelector('[data-testid="decision-view-footer"]') as HTMLElement;
      expect(footer.className).toContain("shrink-0");
      const summaryContainer = footer.firstElementChild as HTMLElement;
      expect(summaryContainer.className).toContain("max-h-20");
      expect(summaryContainer.className).toContain("overflow-y-auto");
      const promptEl = card.querySelector("p") as HTMLElement;
      expect(promptEl.className).toContain("max-h-20");
      expect(promptEl.className).toContain("overflow-y-auto");
    } finally {
      controlsSlot.remove();
    }
  });

  it("sets data-overflow based on the iframe viewport height instead of a hardcoded 640px ceiling", () => {
    const doc = decisionViewDocument('<div class="pv-root">Dynamic content</div>', {
      data: {},
      media: {},
      readOnly: false,
      initialDraft: null,
      resolvedValue: null,
      theme: "dark",
      displayMode: "inline",
      styleVariables: {},
    });

    expect(doc).toContain("var vh=window.innerHeight||doc.clientHeight||0;");
    expect(doc).toContain("var overflows=vh>0?contentH>vh+2:h>640;");
  });
});

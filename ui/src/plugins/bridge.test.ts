// @vitest-environment jsdom
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactJsxRuntime from "react/jsx-runtime";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { MouseEvent as ReactMouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionBar as SdkActionBar,
  FileTree as SdkFileTree,
  LogView as SdkLogView,
  ManagedRoutinesList as SdkManagedRoutinesList,
  MarkdownBlock as SdkMarkdownBlock,
  MarkdownEditor as SdkMarkdownEditor,
  TimeseriesChart as SdkTimeseriesChart,
  type FileTreeNode as SdkFileTreeNode,
} from "../../../packages/plugins/sdk/src/ui/components";
import * as SdkUiExports from "../../../packages/plugins/sdk/src/ui/index";
import { pluginsApi } from "@/api/plugins";
import { SidebarProvider, useSidebar } from "@/context/SidebarContext";
import {
  PluginBridgeContext,
  resolveHostNavigationHref,
  shouldHandleHostNavigationClick,
  useHostNavigation,
  type PluginBridgeContextValue,
} from "./bridge";
import { initPluginBridge } from "./bridge-init";
import { _createReactShimSourceForTests } from "./slots";

function clickEvent(
  overrides: Partial<ReactMouseEvent<HTMLAnchorElement>> = {},
): ReactMouseEvent<HTMLAnchorElement> {
  return {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    currentTarget: {
      hasAttribute: () => false,
    },
    ...overrides,
  } as ReactMouseEvent<HTMLAnchorElement>;
}

afterEach(() => {
  delete globalThis.__paperclipPluginBridge__;
});

function act(callback: () => void) {
  flushSync(callback);
}

describe("plugin host navigation", () => {
  it("resolves plugin page routes into the active company prefix", () => {
    expect(resolveHostNavigationHref("/wiki", "PAP")).toBe("/PAP/wiki");
    expect(resolveHostNavigationHref("/wiki?tab=browse#page", "pap")).toBe(
      "/PAP/wiki?tab=browse#page",
    );
  });

  it("does not double-prefix active company paths or global host paths", () => {
    expect(resolveHostNavigationHref("/PAP/wiki", "PAP")).toBe("/PAP/wiki");
    expect(resolveHostNavigationHref("/pap/wiki", "PAP")).toBe("/pap/wiki");
  });

  it("rewrites legacy instance settings paths into the active company settings scope", () => {
    expect(resolveHostNavigationHref("/instance/settings/plugins", "PAP")).toBe(
      "/PAP/company/settings/instance/plugins",
    );
    expect(resolveHostNavigationHref("/settings/experimental?x=1#auto", "pap")).toBe(
      "/PAP/company/settings/instance/experimental?x=1#auto",
    );
  });

  it("intercepts only same-origin plain left-click navigation", () => {
    expect(shouldHandleHostNavigationClick(clickEvent(), "/PAP/wiki")).toBe(true);
    expect(
      shouldHandleHostNavigationClick(clickEvent({ ctrlKey: true }), "/PAP/wiki"),
    ).toBe(false);
    expect(
      shouldHandleHostNavigationClick(clickEvent(), "/PAP/wiki", "_blank"),
    ).toBe(false);
    expect(
      shouldHandleHostNavigationClick(clickEvent(), "https://example.com/wiki"),
    ).toBe(false);
  });
});

describe("useHostNavigation mobile drawer behavior", () => {
  // React 19's `act` requires the env flag and React DOM client.
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  function makeBridgeValue(): PluginBridgeContextValue {
    return {
      pluginId: "test-plugin",
      hostContext: {
        companyId: "co",
        companyPrefix: "PAP",
        projectId: null,
        entityId: null,
        entityType: null,
        userId: null,
      },
    };
  }

  function setViewport(width: number) {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: width,
    });
    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          matches: /max-width:\s*767px/.test(query) ? width < 768 : false,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
  }

  it("closes the sidebar drawer on mobile after a same-origin navigate()", () => {
    setViewport(390);

    let nav: ReturnType<typeof useHostNavigation> | null = null;
    let sidebar: ReturnType<typeof useSidebar> | null = null;
    function Probe() {
      nav = useHostNavigation();
      sidebar = useSidebar();
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ["/PAP/wiki"] },
          React.createElement(
            SidebarProvider,
            null,
            React.createElement(
              PluginBridgeContext.Provider,
              { value: makeBridgeValue() },
              React.createElement(Probe),
            ),
          ),
        ),
      );
    });

    expect(sidebar!.isMobile).toBe(true);
    act(() => sidebar!.setSidebarOpen(true));
    expect(sidebar!.sidebarOpen).toBe(true);

    act(() => nav!.navigate("/wiki?section=ingest"));
    expect(sidebar!.sidebarOpen).toBe(false);

    act(() => root.unmount());
    container.remove();
  });

  it("leaves the sidebar open on desktop after navigate()", () => {
    setViewport(1280);

    let nav: ReturnType<typeof useHostNavigation> | null = null;
    let sidebar: ReturnType<typeof useSidebar> | null = null;
    function Probe() {
      nav = useHostNavigation();
      sidebar = useSidebar();
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ["/PAP/wiki"] },
          React.createElement(
            SidebarProvider,
            null,
            React.createElement(
              PluginBridgeContext.Provider,
              { value: makeBridgeValue() },
              React.createElement(Probe),
            ),
          ),
        ),
      );
    });

    expect(sidebar!.isMobile).toBe(false);
    expect(sidebar!.sidebarOpen).toBe(true);

    act(() => nav!.navigate("/wiki?section=ingest"));
    expect(sidebar!.sidebarOpen).toBe(true);

    act(() => root.unmount());
    container.remove();
  });
});

describe("plugin SDK FileTree bridge", () => {
  const nodes: SdkFileTreeNode[] = [
    {
      name: "wiki",
      path: "wiki",
      kind: "dir",
      children: [
        {
          name: "index.md",
          path: "wiki/index.md",
          kind: "file",
          children: [],
        },
      ],
    },
  ];

  it("injects the host FileTree implementation through the bridge runtime", () => {
    initPluginBridge(React, ReactDOM);

    const html = renderToStaticMarkup(
      React.createElement(SdkFileTree, {
        nodes,
        expandedPaths: ["wiki"],
        selectedFile: "wiki/index.md",
        onToggleDir: () => undefined,
        onSelectFile: () => undefined,
      }),
    );

    expect(html).toContain('role="tree"');
    expect(html).toContain("wiki");
    expect(html).toContain("index.md");
  });

  it("throws a clear error when the host FileTree implementation is missing", () => {
    globalThis.__paperclipPluginBridge__ = {
      react: React,
      reactJsxRuntime: ReactJsxRuntime,
      reactDom: ReactDOM,
      sdkUi: {},
    };

    expect(() =>
      renderToStaticMarkup(
        React.createElement(SdkFileTree, {
          nodes,
          expandedPaths: ["wiki"],
          onToggleDir: () => undefined,
          onSelectFile: () => undefined,
        }),
      ),
    ).toThrow('Paperclip plugin UI runtime is not initialized for "FileTree"');
  });
});

describe("plugin SDK markdown component bridge", () => {
  it("injects markdown display and editor components through the bridge runtime", () => {
    initPluginBridge(React, ReactDOM);

    const registry = globalThis.__paperclipPluginBridge__?.sdkUi ?? {};
    expect(registry.MarkdownBlock).toBeTypeOf("function");
    expect(registry.MarkdownEditor).toBeTypeOf("function");
    expect(registry.IssuesList).toBeTypeOf("function");
    expect(registry.AssigneePicker).toBeTypeOf("function");
    expect(registry.ProjectPicker).toBeTypeOf("function");
    expect(registry.ManagedRoutinesList).toBeTypeOf("function");
  });

  it("renders plugin-provided markdown components when registered by the host", () => {
    globalThis.__paperclipPluginBridge__ = {
      react: React,
      reactJsxRuntime: ReactJsxRuntime,
      reactDom: ReactDOM,
      sdkUi: {
        MarkdownBlock: ({ content, enableWikiLinks, wikiLinkRoot }: { content: string; enableWikiLinks?: boolean; wikiLinkRoot?: string }) =>
          React.createElement("article", {
            "data-wiki-links": enableWikiLinks ? "true" : "false",
            "data-wiki-root": wikiLinkRoot,
          }, content),
        MarkdownEditor: ({ value }: { value: string }) =>
          React.createElement("textarea", { value, readOnly: true }),
        ManagedRoutinesList: ({ routines }: { routines: Array<{ title: string }> }) =>
          React.createElement("section", null, routines.map((routine) => routine.title).join(", ")),
      },
    };

    const markdownHtml = renderToStaticMarkup(React.createElement(SdkMarkdownBlock, {
      content: "# Wiki",
      enableWikiLinks: true,
      wikiLinkRoot: "/wiki/page",
    }));
    expect(markdownHtml).toContain("# Wiki");
    expect(markdownHtml).toContain('data-wiki-links="true"');
    expect(markdownHtml).toContain('data-wiki-root="/wiki/page"');
    expect(renderToStaticMarkup(React.createElement(SdkMarkdownEditor, { value: "# Wiki", onChange: () => undefined }))).toContain("# Wiki");
    expect(renderToStaticMarkup(React.createElement(SdkManagedRoutinesList, {
      routines: [{ key: "lint", title: "Run lint", status: "active" }],
    }))).toContain("Run lint");
  });
});

describe("plugin React shim", () => {
  it("re-exports every named export from the host React module", () => {
    const source = _createReactShimSourceForTests(React);

    for (const name of Object.keys(React).sort()) {
      if (name === "default") continue;
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      expect(source).toContain(`export const ${name} = R.${name};`);
    }

    expect(source).toContain("export default R;");
    expect(source).toContain("export const useInsertionEffect = R.useInsertionEffect;");
    expect(source).toContain("export const useId = R.useId;");
    expect(source).toContain("export const useSyncExternalStore = R.useSyncExternalStore;");
    expect(source).toContain("export const startTransition = R.startTransition;");
  });
});

describe("plugin jsx runtime bridge", () => {
  it("exposes the host jsx runtime on the bridge registry", () => {
    initPluginBridge(React, ReactDOM);

    const runtime = globalThis.__paperclipPluginBridge__?.reactJsxRuntime as typeof ReactJsxRuntime;
    expect(runtime.jsx).toBeTypeOf("function");
    expect(runtime.jsxs).toBeTypeOf("function");
    expect(runtime.Fragment).toBe(ReactJsxRuntime.Fragment);
  });

  it("renders unkeyed static children through the bridged runtime without key warnings", () => {
    initPluginBridge(React, ReactDOM);
    const runtime = globalThis.__paperclipPluginBridge__?.reactJsxRuntime as typeof ReactJsxRuntime;

    // Mirror what a compiled plugin bundle emits for static multi-child JSX:
    // jsxs() with an unkeyed children array. The previous shim rebuilt this
    // via createElement(type, { children }), which made dev React demand a
    // key on every static child (LOOA-1547 Panel/ProjectKnowledgeTab noise).
    const warnings: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      renderToStaticMarkup(
        runtime.jsxs("section", {
          children: [
            runtime.jsx("header", { children: "static child one" }),
            runtime.jsx("div", { children: "static child two" }),
          ],
        }) as React.ReactElement,
      );
    } finally {
      spy.mockRestore();
    }

    expect(warnings.filter((message) => message.includes("key"))).toEqual([]);
  });
});

describe("plugin SDK UI registry parity and host components", () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("registers every runtime export from @paperclipai/plugin-sdk/ui in host sdkUi", () => {
    initPluginBridge(React, ReactDOM);

    const registry = globalThis.__paperclipPluginBridge__?.sdkUi ?? {};
    const exportNames = Object.keys(SdkUiExports).sort();
    expect(exportNames).toContain("TimeseriesChart");
    expect(exportNames).toContain("ActionBar");
    expect(exportNames).toContain("LogView");

    const missing = exportNames.filter((name) => typeof registry[name] !== "function");
    expect(missing).toEqual([]);
  });

  it("renders TimeseriesChart and LogView through the host bridge registry", () => {
    initPluginBridge(React, ReactDOM);

    const lineHtml = renderToStaticMarkup(
      React.createElement(SdkTimeseriesChart, {
        title: "Daily runs",
        yLabel: "Count",
        data: [
          { timestamp: "2026-12-01T00:00:00Z", value: 3, label: "Day 1" },
          { timestamp: "2026-12-02T00:00:00Z", value: 7, label: "Day 2" },
        ],
      }),
    );
    expect(lineHtml).toContain("Daily runs");
    expect(lineHtml).toContain("Count");
    expect(lineHtml).toContain("<svg");

    const barHtml = renderToStaticMarkup(
      React.createElement(SdkTimeseriesChart, {
        type: "bar",
        data: [{ timestamp: "2026-12-01T00:00:00Z", value: 4 }],
      }),
    );
    expect(barHtml).toContain("<rect");

    const logHtml = renderToStaticMarkup(
      React.createElement(SdkLogView, {
        entries: [
          {
            timestamp: "2026-12-02T10:00:00Z",
            level: "warn",
            message: "Retrying webhook",
            meta: { attempt: 2 },
          },
        ],
      }),
    );
    expect(logHtml).toContain("2026-12-02T10:00:00Z");
    expect(logHtml).toContain("warn");
    expect(logHtml).toContain("Retrying webhook");
    expect(logHtml).toContain("&quot;attempt&quot;:2");
  });

  it("wires ActionBar clicks and confirmation flow through the plugin action bridge", async () => {
    initPluginBridge(React, ReactDOM);
    const performSpy = vi.spyOn(pluginsApi, "bridgePerformAction").mockResolvedValue({ data: { ok: true } } as never);
    const onSuccess = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    const bridgeValue: PluginBridgeContextValue = {
      pluginId: "test-plugin",
      hostContext: {
        companyId: "company-1",
        companyPrefix: "PAP",
        projectId: null,
        entityId: null,
        entityType: null,
        userId: "user-1",
      },
    };

    try {
      act(() => {
        root.render(
          React.createElement(
            PluginBridgeContext.Provider,
            { value: bridgeValue },
            React.createElement(SdkActionBar, {
              actions: [
                { label: "Sync now", actionKey: "sync", params: { full: true } },
                { label: "Reset", actionKey: "reset", variant: "destructive", confirm: true, confirmMessage: "Reset all state?" },
              ],
              onSuccess,
            }),
          ),
        );
      });

      const syncButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Sync now"));
      expect(syncButton).toBeDefined();
      act(() => {
        syncButton!.click();
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(performSpy).toHaveBeenCalledWith("test-plugin", "sync", { full: true }, "company-1", null);
      expect(onSuccess).toHaveBeenCalledWith("sync", { ok: true });

      const resetButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Reset"));
      expect(resetButton).toBeDefined();
      act(() => {
        resetButton!.click();
      });
      expect(performSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Reset all state?");

      const confirmButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Confirm"));
      expect(confirmButton).toBeDefined();
      act(() => {
        confirmButton!.click();
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(performSpy).toHaveBeenCalledWith("test-plugin", "reset", undefined, "company-1", null);
    } finally {
      performSpy.mockRestore();
      act(() => {
        root.unmount();
      });
    }
  });
});

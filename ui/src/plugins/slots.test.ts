// @vitest-environment jsdom

import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  PluginSlotMount,
  _collectRegisterableExportNamesForTests,
  _resetPluginModuleLoader,
  registerPluginWebComponent,
  type ResolvedPluginSlot,
} from "./slots";

let roots: Root[] = [];

afterEach(() => {
  for (const root of roots) {
    flushSync(() => {
      root.unmount();
    });
  }
  roots = [];
  _resetPluginModuleLoader();
});

describe("plugin slot export registration", () => {
  it("keeps declared missing exports visible for diagnostics", () => {
    const exports = _collectRegisterableExportNamesForTests(
      { Page: () => null },
      new Set(["Page", "MissingRouteSidebar"]),
    );

    expect([...exports]).toEqual(["Page", "MissingRouteSidebar"]);
  });

  it("registers component-like module exports even when the current contribution did not declare them", () => {
    const exports = _collectRegisterableExportNamesForTests(
      {
        Page: () => null,
        RouteSidebar: () => null,
        webComponentTag: "paperclip-widget",
        metadata: { ignored: true },
        count: 1,
        default: () => null,
      },
      new Set(["Page"]),
    );

    expect(exports).toEqual(new Set(["Page", "RouteSidebar", "webComponentTag"]));
  });

  it("updates an already-mounted placeholder when the slot export registers later", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const slot: ResolvedPluginSlot = {
      type: "routeSidebar",
      id: "content-machine-sidebar",
      displayName: "Content",
      exportName: "ContentMachineRouteSidebar",
      routePath: "content-machine",
      pluginId: "content-machine-plugin",
      pluginKey: "content-machine",
      pluginDisplayName: "Content Machine",
      pluginVersion: "1.0.0",
    };

    flushSync(() => {
      root.render(createElement(PluginSlotMount, {
        slot,
        context: { companyId: "company-1", companyPrefix: "PAP" },
        missingBehavior: "placeholder",
      }));
    });

    expect(container.textContent).toContain("Content Machine: Content");

    flushSync(() => {
      registerPluginWebComponent("content-machine", "ContentMachineRouteSidebar", "paperclip-test-sidebar");
    });

    expect(container.textContent).not.toContain("Content Machine: Content");
    expect(container.querySelector("paperclip-test-sidebar")).not.toBeNull();
  });

  it("mounts web-component slots with componentProps and fallback, forwarding extra props", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const slot: ResolvedPluginSlot = {
      type: "sidebarFooterAction",
      id: "support-feedback",
      displayName: "Feedback",
      exportName: "SupportFeedbackElement",
      pluginId: "paperclip-support",
      pluginKey: "paperclip-support",
      pluginDisplayName: "Paperclip Support",
      pluginVersion: "0.1.7",
    };

    registerPluginWebComponent("paperclip-support", "SupportFeedbackElement", "paperclip-feedback-action");

    flushSync(() => {
      root.render(createElement(PluginSlotMount, {
        slot,
        context: { companyId: "company-1", companyPrefix: "PAP" },
        componentProps: { sidebarFooterAction: { variant: "sidebar" } },
        fallback: createElement("span", null, "Legacy fallback"),
      }));
    });

    const el = container.querySelector("paperclip-feedback-action") as (HTMLElement & {
      pluginSlot?: ResolvedPluginSlot;
      pluginContext?: unknown;
      pluginComponentProps?: Record<string, unknown>;
      sidebarFooterAction?: { variant: string };
    }) | null;

    expect(container.textContent).not.toContain("Legacy fallback");
    expect(el).not.toBeNull();
    expect(el?.pluginSlot).toEqual(slot);
    expect(el?.pluginContext).toEqual({ companyId: "company-1", companyPrefix: "PAP" });
    expect(el?.pluginComponentProps).toEqual({ sidebarFooterAction: { variant: "sidebar" } });
    expect(el?.sidebarFooterAction).toEqual({ variant: "sidebar" });
  });

  it("uses fallback for web-component slots when reactOnly is set", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const slot: ResolvedPluginSlot = {
      type: "organizationSwitcher",
      id: "organizations",
      displayName: "Organizations",
      exportName: "OrganizationsElement",
      pluginId: "paperclip-account",
      pluginKey: "paperclip-account",
      pluginDisplayName: "Paperclip Account",
      pluginVersion: "0.1.4",
    };

    registerPluginWebComponent("paperclip-account", "OrganizationsElement", "paperclip-org-switcher");

    flushSync(() => {
      root.render(createElement(PluginSlotMount, {
        slot,
        context: { companyId: "company-1", companyPrefix: "PAP" },
        componentProps: { organizationSwitcher: { collapsed: false } },
        fallback: createElement("span", null, "Built-in switcher"),
        reactOnly: true,
      }));
    });

    expect(container.querySelector("paperclip-org-switcher")).toBeNull();
    expect(container.textContent).toContain("Built-in switcher");
  });
});

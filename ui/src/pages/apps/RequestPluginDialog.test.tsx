// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { resetProductAnalyticsForTest, startProductAnalytics } from "@/lib/analytics/product-analytics";
import { RequestPluginDialog } from "./RequestPluginDialog";

const createIssue = vi.hoisted(() => vi.fn());
vi.mock("@/api/issues", () => ({ issuesApi: { create: createIssue } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "local-qa" }) }));

it("captures one plugin request after the issue is saved, with the submitted flags", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const capture = vi.fn();
  startProductAnalytics({ token: "local", apiHost: "/_ph", uiHost: null, environment: "test", stackId: "local", replayEnabled: false }, {
    load: async () => ({ init: vi.fn(), register: vi.fn(), identify: vi.fn(), reset: vi.fn(), group: vi.fn(), capture }),
    schedule: (start) => { start(); return () => {}; },
  });
  let finishSave!: (issue: { identifier: string }) => void;
  createIssue.mockReturnValue(new Promise(resolve => { finishSave = resolve; }));
  const client = new QueryClient();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><RequestPluginDialog searchedName="QA plugin" /></QueryClientProvider>));
    await act(async () => container.querySelector("button")!.click());
    const form = document.querySelector("form")!;
    expect(form.querySelector<HTMLInputElement>('[name="name"]')!.value).toBe("QA plugin");
    form.querySelector<HTMLInputElement>('[name="url"]')!.value = "https://example.com";
    await act(async () => form.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    form.querySelector<HTMLInputElement>('[name="email"]')!.value = "qa@example.com";
    await act(async () => form.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledWith("local-qa", expect.objectContaining({
      allowDuplicate: true,
      pluginAvailabilityNotification: { pluginName: "QA plugin", email: "qa@example.com" },
      idempotencyKey: expect.any(String),
      description: "Website: https://example.com\n\nEmail me when available: qa@example.com",
    }));
    expect(capture).not.toHaveBeenCalled();
    await act(async () => {
      finishSave({ identifier: "QA-1" });
      await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    });
    expect(document.body.textContent).toContain("Request submitted");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith("plugin_request_submitted", {
      source: "plugins_empty_search", has_website: "true", notification_opt_in: "true",
    }, expect.anything());
  } finally {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    resetProductAnalyticsForTest();
    vi.unstubAllGlobals();
  }
});

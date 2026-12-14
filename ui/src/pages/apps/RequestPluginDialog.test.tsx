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
  let finishSave!: (issue: { identifier: string; pluginAvailabilitySubscription: "subscribed" }) => void;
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
    expect(form.querySelector('input[type="email"]')).toBeNull();
    await act(async () => form.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledWith("local-qa", expect.objectContaining({
      allowDuplicate: true,
      pluginAvailabilityNotification: { pluginName: "QA plugin" },
      idempotencyKey: expect.any(String),
      description: "Website: https://example.com",
    }));
    expect(capture).not.toHaveBeenCalled();
    await act(async () => {
      finishSave({ identifier: "QA-1", pluginAvailabilitySubscription: "subscribed" });
      await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    });
    expect(document.body.textContent).toContain("Request submitted");
    expect(document.body.textContent).toContain("We’ll email you when this integration is available.");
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

it("changes the retry key when consent changes and explains when email is unavailable", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  createIssue.mockReset();
  createIssue
    .mockRejectedValueOnce(new Error("Connection dropped"))
    .mockRejectedValueOnce(new Error("Connection dropped"))
    .mockResolvedValueOnce({ identifier: "QA-2", pluginAvailabilitySubscription: "unavailable" });
  const client = new QueryClient();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><RequestPluginDialog searchedName="QA plugin" /></QueryClientProvider>));
    await act(async () => container.querySelector("button")!.click());
    const form = document.querySelector("form")!;
    const submit = async (call: number) => {
      await act(async () => form.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
      await vi.waitFor(() => expect(createIssue).toHaveBeenCalledTimes(call));
    };
    await submit(1);
    expect(createIssue.mock.calls[0][1].pluginAvailabilityNotification).toBeUndefined();
    await vi.waitFor(() => expect(form.querySelector('[role="alert"]')).not.toBeNull());
    await submit(2);
    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false));
    expect(createIssue.mock.calls[1][1].idempotencyKey).toBe(createIssue.mock.calls[0][1].idempotencyKey);
    await act(async () => form.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    await submit(3);
    expect(createIssue.mock.calls[2][1].idempotencyKey).not.toBe(createIssue.mock.calls[1][1].idempotencyKey);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Email updates weren’t enabled"));
    expect(document.body.textContent).toContain("QA-2");
    expect(document.body.textContent).not.toContain("We’ll email you");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  }
});

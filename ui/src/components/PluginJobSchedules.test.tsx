// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginJobSchedules } from "./PluginJobSchedules";

const listJobs = vi.hoisted(() => vi.fn());
const updateJob = vi.hoisted(() => vi.fn());

vi.mock("@/api/plugins", () => ({ pluginsApi: { listJobs, updateJob } }));

const job = {
  id: "job-1",
  pluginId: "plugin-1",
  jobKey: "sync",
  schedule: "0 * * * *",
  scheduleOverride: null,
  pausedByOperator: false,
  defaultSchedule: "0 * * * *",
  status: "active",
  nextRunAt: null,
  updatedAt: "2026-01-01T00:00:00Z",
};

async function render() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <PluginJobSchedules pluginId="plugin-1" />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  return { container, root };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PluginJobSchedules", () => {
  it("renders nothing when the plugin has no manifest jobs", async () => {
    listJobs.mockResolvedValue([{ ...job, defaultSchedule: null }]);
    const { container } = await render();
    expect(container.textContent).toBe("");
  });

  it("pauses a job and resets an override through the API", async () => {
    listJobs.mockResolvedValue([{ ...job, scheduleOverride: "*/15 * * * *", schedule: "*/15 * * * *" }]);
    updateJob.mockResolvedValue({ ...job });
    const { container } = await render();
    const buttons = Array.from(container.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent === text)!;
    expect(container.textContent).toContain("Custom schedule");
    await act(async () => { byText("Pause").click(); });
    expect(updateJob).toHaveBeenCalledWith("plugin-1", "job-1", { paused: true });
    await act(async () => { byText("Reset to default").click(); });
    expect(updateJob).toHaveBeenCalledWith("plugin-1", "job-1", { reset: true });
  });
});

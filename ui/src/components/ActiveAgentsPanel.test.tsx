import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { ActiveAgentsPanel } from "./ActiveAgentsPanel";

vi.mock("./transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({ transcriptByRun: new Map(), hasOutputForRun: () => false }),
}));
vi.mock("./RunChatSurface", () => ({ RunChatSurface: () => null }));

it("shows the empty message only after the live runs query returns an empty list", () => {
  const client = new QueryClient();
  const panel = <QueryClientProvider client={client}><ActiveAgentsPanel companyId="company-1" /></QueryClientProvider>;
  const pending = renderToStaticMarkup(panel);
  expect(pending).toContain('aria-busy="true"');
  expect(pending).not.toContain("No recent agent runs.");
  client.setQueryData([...queryKeys.liveRuns("company-1"), "dashboard", { minRunCount: 4, dedupeLinkedTasks: false }], []);
  expect(renderToStaticMarkup(panel)).toContain("No recent agent runs.");
  client.clear();
});

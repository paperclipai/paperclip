// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsApi, type AgentPrewarmSource } from "../api/agents";
import { api } from "../api/client";
import { useAgentPrewarm } from "./useAgentPrewarm";

function Probe({
  agentId,
  companyId,
  source = "composer",
  enabled = true,
}: {
  agentId: string | null | undefined;
  companyId?: string | null;
  source?: AgentPrewarmSource;
  enabled?: boolean;
}) {
  useAgentPrewarm({ agentId, companyId, source, enabled });
  return null;
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

describe("useAgentPrewarm", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.restoreAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function renderProbe(props: Parameters<typeof Probe>[0]) {
    flushSync(() => root.render(<Probe {...props} />));
    await flush();
  }

  it("prewarms on initial mount and deduplicates re-renders for the same agent", async () => {
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted", agentId: "agent-a" });

    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: true });
    expect(prewarmSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).toHaveBeenCalledWith("agent-a", { source: "composer" }, "co-1");

    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: true });
    expect(prewarmSpy).toHaveBeenCalledTimes(1);
  });

  it("immediately passes previousAgentId when switching agents in the same company", async () => {
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: true });
    await renderProbe({ agentId: "agent-b", companyId: "co-1", source: "composer", enabled: true });
    await renderProbe({ agentId: "agent-c", companyId: "co-1", source: "composer", enabled: true });

    expect(prewarmSpy).toHaveBeenCalledTimes(3);
    expect(prewarmSpy).toHaveBeenNthCalledWith(1, "agent-a", { source: "composer" }, "co-1");
    expect(prewarmSpy).toHaveBeenNthCalledWith(2, "agent-b", { source: "composer", previousAgentId: "agent-a" }, "co-1");
    expect(prewarmSpy).toHaveBeenNthCalledWith(3, "agent-c", { source: "composer", previousAgentId: "agent-b" }, "co-1");
  });

  it("resets deduplication when disabled or cleared and omits stale previousAgentId on re-open", async () => {
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: true });
    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: false });
    await renderProbe({ agentId: "agent-b", companyId: "co-1", source: "composer", enabled: true });

    expect(prewarmSpy).toHaveBeenCalledTimes(2);
    expect(prewarmSpy).toHaveBeenNthCalledWith(1, "agent-a", { source: "composer" }, "co-1");
    expect(prewarmSpy).toHaveBeenNthCalledWith(2, "agent-b", { source: "composer" }, "co-1");
  });

  it("does not pass previousAgentId across different companies", async () => {
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "onboarding", enabled: true });
    await renderProbe({ agentId: "agent-b", companyId: "co-2", source: "onboarding", enabled: true });

    expect(prewarmSpy).toHaveBeenCalledTimes(2);
    expect(prewarmSpy).toHaveBeenNthCalledWith(1, "agent-a", { source: "onboarding" }, "co-1");
    expect(prewarmSpy).toHaveBeenNthCalledWith(2, "agent-b", { source: "onboarding" }, "co-2");
  });

  it("skips when disabled or agentId is empty", async () => {
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    await renderProbe({ agentId: null, companyId: "co-1", source: "composer", enabled: true });
    await renderProbe({ agentId: "   ", companyId: "co-1", source: "composer", enabled: true });
    await renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: false });

    expect(prewarmSpy).not.toHaveBeenCalled();
  });

  it("swallows errors silently without throwing or unhandled rejections", async () => {
    const postSpy = vi.spyOn(api, "post").mockRejectedValue(new Error("404 Not Found"));

    await expect(
      renderProbe({ agentId: "agent-a", companyId: "co-1", source: "composer", enabled: true }),
    ).resolves.toBeUndefined();

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(
      "/agents/agent-a/prewarm?companyId=co-1",
      { source: "composer" },
    );

    const directResult = await agentsApi.prewarm("agent/with space", { source: "onboarding", previousAgentId: "agent-old" }, "co-1");
    expect(directResult).toBeNull();
    expect(postSpy).toHaveBeenLastCalledWith(
      "/agents/agent%2Fwith%20space/prewarm?companyId=co-1",
      { source: "onboarding", previousAgentId: "agent-old" },
    );
  });
});

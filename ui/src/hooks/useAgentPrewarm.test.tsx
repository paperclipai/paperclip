// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSkillMentionHref } from "@paperclipai/shared";
import { agentsApi, type AgentPrewarmSource } from "../api/agents";
import { api } from "../api/client";
import {
  DEFAULT_PREWARM_SKILL_DEBOUNCE_MS,
  extractMentionedSkillKeys,
  useAgentPrewarm,
} from "./useAgentPrewarm";

function Probe({
  agentId,
  companyId,
  projectId,
  mentionedSkillKeys,
  source = "composer",
  enabled = true,
  skillDebounceMs,
}: {
  agentId: string | null | undefined;
  companyId?: string | null;
  projectId?: string | null;
  mentionedSkillKeys?: readonly string[] | null;
  source?: AgentPrewarmSource;
  enabled?: boolean;
  skillDebounceMs?: number;
}) {
  useAgentPrewarm({
    agentId,
    companyId,
    projectId,
    mentionedSkillKeys,
    source,
    enabled,
    skillDebounceMs,
  });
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
    vi.useRealTimers();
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

  it("triggers immediate re-prewarm when projectId changes", async () => {
    vi.useFakeTimers();
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    flushSync(() => root.render(<Probe agentId="agent-a" companyId="co-1" projectId="proj-1" source="composer" />));
    expect(prewarmSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).toHaveBeenNthCalledWith(1, "agent-a", { source: "composer", projectId: "proj-1" }, "co-1");

    flushSync(() => root.render(<Probe agentId="agent-a" companyId="co-1" projectId="proj-2" source="composer" />));
    expect(prewarmSpy).toHaveBeenCalledTimes(2);
    expect(prewarmSpy).toHaveBeenNthCalledWith(2, "agent-a", { source: "composer", projectId: "proj-2" }, "co-1");

    flushSync(() => root.render(<Probe agentId="agent-a" companyId="co-1" projectId={null} source="composer" />));
    expect(prewarmSpy).toHaveBeenCalledTimes(3);
    expect(prewarmSpy).toHaveBeenNthCalledWith(3, "agent-a", { source: "composer" }, "co-1");
  });

  it("debounces skill-only mention changes with sorted unique keys and dedupes equivalent key sets", async () => {
    vi.useFakeTimers();
    const prewarmSpy = vi.spyOn(agentsApi, "prewarm").mockResolvedValue({ status: "accepted" });

    flushSync(() =>
      root.render(
        <Probe
          agentId="agent-a"
          companyId="co-1"
          projectId="proj-1"
          mentionedSkillKeys={[]}
          source="composer"
        />,
      ),
    );
    expect(prewarmSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).toHaveBeenNthCalledWith(1, "agent-a", { source: "composer", projectId: "proj-1" }, "co-1");

    flushSync(() =>
      root.render(
        <Probe
          agentId="agent-a"
          companyId="co-1"
          projectId="proj-1"
          mentionedSkillKeys={["zeta-skill"]}
          source="composer"
        />,
      ),
    );
    vi.advanceTimersByTime(DEFAULT_PREWARM_SKILL_DEBOUNCE_MS - 50);
    expect(prewarmSpy).toHaveBeenCalledTimes(1);

    flushSync(() =>
      root.render(
        <Probe
          agentId="agent-a"
          companyId="co-1"
          projectId="proj-1"
          mentionedSkillKeys={["zeta-skill", "alpha-skill", "zeta-skill", " "]}
          source="composer"
        />,
      ),
    );
    vi.advanceTimersByTime(DEFAULT_PREWARM_SKILL_DEBOUNCE_MS - 1);
    expect(prewarmSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(prewarmSpy).toHaveBeenCalledTimes(2);
    expect(prewarmSpy).toHaveBeenNthCalledWith(
      2,
      "agent-a",
      {
        source: "composer",
        projectId: "proj-1",
        mentionedSkillKeys: ["alpha-skill", "zeta-skill"],
      },
      "co-1",
    );

    flushSync(() =>
      root.render(
        <Probe
          agentId="agent-a"
          companyId="co-1"
          projectId="proj-1"
          mentionedSkillKeys={["alpha-skill", "zeta-skill", "alpha-skill"]}
          source="composer"
        />,
      ),
    );
    vi.advanceTimersByTime(DEFAULT_PREWARM_SKILL_DEBOUNCE_MS + 100);
    expect(prewarmSpy).toHaveBeenCalledTimes(2);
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
      renderProbe({
        agentId: "agent-a",
        companyId: "co-1",
        projectId: "proj-1",
        mentionedSkillKeys: ["skill-b", "skill-a"],
        source: "composer",
        enabled: true,
      }),
    ).resolves.toBeUndefined();

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(
      "/agents/agent-a/prewarm?companyId=co-1",
      {
        source: "composer",
        projectId: "proj-1",
        mentionedSkillKeys: ["skill-a", "skill-b"],
      },
    );

    const directResult = await agentsApi.prewarm(
      "agent/with space",
      { source: "onboarding", previousAgentId: "agent-old", projectId: "proj-2", mentionedSkillKeys: ["k1"] },
      "co-1",
    );
    expect(directResult).toBeNull();
    expect(postSpy).toHaveBeenLastCalledWith(
      "/agents/agent%2Fwith%20space/prewarm?companyId=co-1",
      { source: "onboarding", previousAgentId: "agent-old", projectId: "proj-2", mentionedSkillKeys: ["k1"] },
    );
  });

  it("extracts skill:// mentions, resolves skill IDs to canonical keys, deduplicates, and sorts", () => {
    const hrefB = buildSkillMentionHref("11111111-1111-4111-8111-111111111111", "zeta");
    const hrefA = buildSkillMentionHref("22222222-2222-4222-8222-222222222222", "alpha");
    const hrefUnknown = buildSkillMentionHref("33333333-3333-4333-8333-333333333333", "fallback");
    const keys = extractMentionedSkillKeys(
      [
        `Use [/zeta](${hrefB}) and [/alpha](${hrefA})`,
        `Repeat [/zeta](${hrefB}) plus [/fallback](${hrefUnknown})`,
        "No skills here",
      ],
      [
        { id: "11111111-1111-4111-8111-111111111111", key: "company/zeta" },
        { id: "22222222-2222-4222-8222-222222222222", key: "company/alpha" },
      ],
    );
    expect(keys).toEqual([
      "33333333-3333-4333-8333-333333333333",
      "company/alpha",
      "company/zeta",
    ]);
    expect(extractMentionedSkillKeys(["Plain text without scheme"])).toEqual([]);
  });
});

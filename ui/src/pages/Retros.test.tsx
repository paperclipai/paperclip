// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { RetroDetail } from "@paperclipai/shared";
import { RetroReview } from "./Retros";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

describe("Retros review", () => {
  it("filters decisions, offers undo, and exposes apply for accepted suggestions", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const apply = vi.fn();
    const decide = vi.fn();
    const detail: RetroDetail = {
      agents: [{ agentId: "engineer", name: "Engineer", runs: 3, failures: 2, retries: 1 }],
      batches: [],
      suggestions: [{
        id: "proposal", agentId: "engineer", kind: "prompt", targetPath: "AGENTS.md", title: "Review failed commands",
        why: "Two failed attempts repeated the same error.", severity: "medium", occurrences: 2,
        diff: "@@ -1 +1 @@\n-old\n+new", baseRef: "abcdef0123", decision: "pending", batchId: null,
      }],
    };
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(node => node.textContent === label || node.getAttribute("aria-label") === label);
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    const render = async () => act(async () => root.render(<RetroReview detail={detail} busy={false} decide={decide} apply={apply} />));

    try {
      await render();
      expect(container.textContent).toContain("0 of 1 reviewed");
      expect(container.querySelector("pre")?.textContent).toContain("+new");
      await click("Accept");
      expect(decide).toHaveBeenCalledWith("proposal", "accepted");
      detail.suggestions[0]!.decision = "accepted";
      await render();
      expect(container.textContent).toContain("No pending suggestions");
      await click("Apply to agent instructions (1)");
      expect(apply).toHaveBeenCalledOnce();
      await click("Accepted");
      expect(container.textContent).toContain("Base abcdef01");
      await click("Undo accepted decision");
      expect(decide).toHaveBeenLastCalledWith("proposal", "pending");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

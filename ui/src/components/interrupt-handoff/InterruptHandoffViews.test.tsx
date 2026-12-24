import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { describeReassignInterrupt } from "@/lib/interrupt-handoff";
import { InterruptAssignConfirm } from "./InterruptHandoffViews";

vi.mock("@/lib/ui-refresh", () => ({
  uiRefresh: true,
  uiStyle: (_production: string, refresh: string) => refresh,
}));

it("pairs the handoff warning fill with a theme-aware label in UI Refresh", () => {
  const markup = renderToStaticMarkup(
    <InterruptAssignConfirm
      copy={describeReassignInterrupt()}
      to={{ agentId: null, userId: "user" }}
      resolvers={{}}
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  const action = markup.match(/<button[^>]*data-testid="interrupt-assign-confirm-action"[^>]*>/)?.[0];
  expect(action).toContain("bg-warning");
  expect(action).toContain("text-background");
  expect(action).not.toContain("text-white");
});

// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExternalObjectSummary, ExternalObjectSummaryItem } from "@paperclipai/shared";
import { ExternalObjectStatusSummary } from "./ExternalObjectStatusSummary";

function makeSummary(overrides: Partial<ExternalObjectSummary> = {}): ExternalObjectSummary {
  return {
    total: 0,
    byStatusCategory: {},
    byLiveness: {},
    highestSeverity: "muted",
    staleCount: 0,
    authRequiredCount: 0,
    unreachableCount: 0,
    objects: [],
    ...overrides,
  };
}

const closedMutedObject: ExternalObjectSummaryItem = {
  id: "obj-1",
  providerKey: "github",
  objectType: "pull_request",
  displayTitle: "acme/app#42",
  statusCategory: "closed",
  statusTone: "muted",
  liveness: "fresh",
  isTerminal: true,
};

describe("ExternalObjectStatusSummary", () => {
  it("renders nothing for a summary of one closed, muted object", () => {
    const summary = makeSummary({
      total: 1,
      byStatusCategory: { closed: 1 },
      byLiveness: { fresh: 1 },
      highestSeverity: "muted",
      objects: [closedMutedObject],
    });

    expect(renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />)).toBe("");
  });

  it("uses the most common known category when no listed object has the summary tone", () => {
    const summary = makeSummary({
      total: 1,
      byStatusCategory: { closed: 1 },
      byLiveness: { fresh: 1 },
      highestSeverity: "danger",
      objects: [closedMutedObject],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe("closed");
    expect(badge?.getAttribute("data-external-tone")).toBe("danger");
  });

  it("shows the unreachable category when a failed refresh raised the tone over a succeeded object", () => {
    const summary = makeSummary({
      total: 1,
      byStatusCategory: { succeeded: 1 },
      byLiveness: { unreachable: 1 },
      highestSeverity: "danger",
      unreachableCount: 1,
      objects: [{ ...closedMutedObject, statusCategory: "succeeded", statusTone: "success",
        liveness: "unreachable", isTerminal: false }],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe("unreachable");
    expect(badge?.getAttribute("data-external-tone")).toBe("danger");
  });

  it("ignores unknown and picks the most common known category for the fallback", () => {
    const summary = makeSummary({
      total: 5,
      byStatusCategory: { unknown: 2, failed: 2, closed: 1 },
      byLiveness: { fresh: 5 },
      highestSeverity: "danger",
      objects: [],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);

    expect(container.querySelector("[data-external-status]")?.getAttribute("data-external-status")).toBe("failed");
  });
});

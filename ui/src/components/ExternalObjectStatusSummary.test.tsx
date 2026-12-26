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

  it("counts only the unreachable objects when a mixed summary shows unreachable", () => {
    const fresh: ExternalObjectSummaryItem = {
      ...closedMutedObject,
      id: "obj-fresh",
      statusCategory: "succeeded",
      statusTone: "success",
      liveness: "fresh",
      isTerminal: false,
    };
    const summary = makeSummary({
      total: 10,
      byStatusCategory: { succeeded: 10 },
      byLiveness: { fresh: 9, unreachable: 1 },
      highestSeverity: "danger",
      unreachableCount: 1,
      objects: [
        ...Array.from({ length: 9 }, (_, index) => ({ ...fresh, id: `obj-fresh-${index}` })),
        { ...fresh, id: "obj-unreachable", liveness: "unreachable" },
      ],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe("unreachable");
    expect(badge?.textContent).toBe("1");
  });

  it("keeps the status-tone count when the unreachable category came from a listed object", () => {
    const fresh: ExternalObjectSummaryItem = {
      ...closedMutedObject,
      id: "obj-fresh",
      statusCategory: "succeeded",
      statusTone: "success",
      liveness: "fresh",
      isTerminal: false,
    };
    const summary = makeSummary({
      total: 10,
      byStatusCategory: { succeeded: 9, unreachable: 1 },
      byLiveness: { fresh: 10 },
      highestSeverity: "danger",
      unreachableCount: 0,
      objects: [
        ...Array.from({ length: 9 }, (_, index) => ({ ...fresh, id: `obj-fresh-${index}` })),
        { ...fresh, id: "obj-unreachable-category", statusCategory: "unreachable", statusTone: "danger" },
      ],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe("unreachable");
    expect(badge?.textContent).toBe("1");
  });

  it.each([
    ["auth_required", "danger", { fresh: 8, auth_required: 2 }, 2],
    ["rate_limited", "warning", { fresh: 7, rate_limited: 3 }, 3],
  ] as const)("counts the %s liveness category when a mixed summary shows it", (category, tone, byLiveness, count) => {
    const summary = makeSummary({
      total: 10,
      byStatusCategory: { succeeded: 10 },
      byLiveness,
      highestSeverity: tone,
      authRequiredCount: category === "auth_required" ? count : 0,
      objects: [{ ...closedMutedObject, statusCategory: "succeeded", statusTone: "success", liveness: "fresh", isTerminal: false }],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe(category);
    expect(badge?.textContent).toBe(String(count));
  });

  it("keeps the total for a most-common status-category fallback instead of a liveness count", () => {
    const summary = makeSummary({
      total: 8,
      byStatusCategory: { unreachable: 5, succeeded: 3 },
      byLiveness: { fresh: 8 },
      highestSeverity: "danger",
      unreachableCount: 0,
      objects: [],
    });
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(<ExternalObjectStatusSummary summary={summary} />);
    const badge = container.querySelector("[data-external-status]");

    expect(badge?.getAttribute("data-external-status")).toBe("unreachable");
    expect(badge?.textContent).toBe("8");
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

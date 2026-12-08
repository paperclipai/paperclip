// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrustPresetSection } from "./TrustPresetSection";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

function renderSection(props: Parameters<typeof TrustPresetSection>[0]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<TrustPresetSection {...props} />);
  });
  return container;
}

describe("TrustPresetSection requireBoundaryBeforeCommit", () => {
  it("defers committing low_trust_review until a concrete boundary is selected", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      requireBoundaryBeforeCommit: true,
      companyId: "company-1",
      permissions: { trustPreset: "standard", canCreateAgents: true, canCreateSkills: true },
      projectCandidates: [],
      issueCandidates: [{ id: "issue-1", label: "SOC-1 · First task" }],
      onChange,
    });

    const lowTrustCard = Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
      .find((btn) => btn.textContent?.includes("Low-trust review"));
    expect(lowTrustCard).toBeTruthy();

    act(() => {
      lowTrustCard!.click();
    });

    // Clicking Low-trust review without a boundary must NOT immediately persist an unscoped low-trust policy.
    expect(onChange).not.toHaveBeenCalled();
    expect(el.textContent).toContain("Select a boundary to enable low-trust review");

    // Selecting a concrete boundary commits both low_trust_review and the boundary in one call.
    const selects = el.querySelectorAll<HTMLSelectElement>("select");
    expect(selects.length).toBe(2);
    const targetSelect = selects[1]!;
    act(() => {
      targetSelect.value = "issue-1";
      targetSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      trustPreset: "low_trust_review",
      authorizationPolicy: expect.objectContaining({
        trustPreset: "low_trust_review",
        trustBoundary: expect.objectContaining({
          mode: "low_trust_review",
          companyId: "company-1",
          rootIssueId: "issue-1",
        }),
      }),
    }));
  });

  it("cancels a pending low-trust draft when switching back to Standard without firing onChange", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      requireBoundaryBeforeCommit: true,
      companyId: "company-1",
      permissions: { trustPreset: "standard" },
      projectCandidates: [{ id: "project-1", label: "Core" }],
      issueCandidates: [],
      onChange,
    });

    const cards = Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
    const lowTrustCard = cards.find((btn) => btn.textContent?.includes("Low-trust review"))!;
    const standardCard = cards.find((btn) => btn.textContent?.includes("Standard"))!;

    act(() => {
      lowTrustCard.click();
    });
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      standardCard.click();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still allows restoring Standard immediately when an agent already has persisted unscoped low-trust", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      requireBoundaryBeforeCommit: true,
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: [],
      issueCandidates: [{ id: "issue-1", label: "SOC-1 · First task" }],
      onChange,
    });

    expect(el.textContent).toContain("Containment not configured");

    const standardCard = Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
      .find((btn) => btn.textContent?.includes("Standard"))!;

    act(() => {
      standardCard.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      trustPreset: "standard",
      authorizationPolicy: {},
    }));
  });
});

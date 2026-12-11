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

describe("TrustPresetSection", () => {
  it("applies low_trust_review immediately when selected", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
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

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      trustPreset: "low_trust_review",
      canCreateAgents: false,
    }));
  });

  it("defaults boundary type to root_issue when no projects exist and issues are available", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: [],
      issueCandidates: [{ id: "issue-1", label: "SOC-1 · First task" }],
      onChange,
    });

    const selects = el.querySelectorAll<HTMLSelectElement>("select");
    expect(selects.length).toBe(2);
    expect(selects[0]!.value).toBe("root_issue");

    act(() => {
      selects[1]!.value = "issue-1";
      selects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      trustPreset: "low_trust_review",
      authorizationPolicy: expect.objectContaining({
        trustBoundary: expect.objectContaining({
          mode: "low_trust_review",
          companyId: "company-1",
          rootIssueId: "issue-1",
        }),
      }),
    }));
  });

  it("lets users change boundary type on a saved boundary without snapping back", () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: {
            mode: "low_trust_review",
            companyId: "company-1",
            projectIds: ["project-1"],
          },
        },
      },
      projectCandidates: [{ id: "project-1", label: "Core" }],
      issueCandidates: [{ id: "issue-1", label: "SOC-1 · First task" }],
      onChange,
    });

    const typeSelect = el.querySelectorAll<HTMLSelectElement>("select")[0]!;
    expect(typeSelect.value).toBe("project");

    act(() => {
      typeSelect.value = "root_issue";
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(typeSelect.value).toBe("root_issue");
  });
});

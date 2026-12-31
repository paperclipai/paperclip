// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrustPresetSection } from "./TrustPresetSection";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  localStorage.clear();
});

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

function getProjectTrigger(el: HTMLElement): HTMLButtonElement | null {
  const label = Array.from(el.querySelectorAll("label")).find(
    (node) => node.textContent?.trim() === "Project",
  );
  const targetId = label?.getAttribute("for");
  return targetId ? el.querySelector<HTMLButtonElement>(`button[id="${CSS.escape(targetId)}"]`) : null;
}

async function openProjectPicker(el: HTMLElement) {
  const trigger = getProjectTrigger(el);
  expect(trigger).toBeTruthy();
  await act(async () => {
    trigger!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.querySelector('input[placeholder="Search projects..."]')).not.toBeNull();
  });
}

async function typeProjectSearch(value: string) {
  const input = document.body.querySelector<HTMLInputElement>('input[placeholder="Search projects..."]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function getProjectOptionButtons(): HTMLButtonElement[] {
  return Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-mobile-entity-picker-list] button"));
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

  it("uses the standard searchable project selector with icons, colors, and privacy indicators", async () => {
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
      projectCandidates: [
        {
          id: "project-1",
          label: "Low trust Paperclip",
          description: "Containment review repository",
          icon: "flame",
          color: "#ef4444",
          visibility: "company",
        },
        {
          id: "project-2",
          label: "Security Ops",
          description: "Internal audit tooling",
          icon: "shield",
          color: "#3b82f6",
          visibility: "private",
        },
      ],
      issueCandidates: [],
      onChange,
    });

    expect(el.querySelectorAll("select")).toHaveLength(1);
    const trigger = getProjectTrigger(el);
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain("Low trust Paperclip");
    expect(trigger!.querySelector("svg.lucide-flame")).not.toBeNull();

    await openProjectPicker(el);
    expect(getProjectOptionButtons().map((btn) => btn.textContent?.trim())).toEqual([
      "No project",
      "Low trust Paperclip",
      "Security Ops",
    ]);

    const securityOption = getProjectOptionButtons().find((btn) => btn.textContent?.trim() === "Security Ops");
    expect(securityOption?.querySelector("svg.lucide-shield")).not.toBeNull();
    expect(securityOption?.querySelector('[aria-label="Private project"]')).not.toBeNull();

    await typeProjectSearch("audit");
    expect(getProjectOptionButtons().map((btn) => btn.textContent?.trim())).toEqual([
      "No project",
      "Security Ops",
    ]);

    const filteredSecurity = getProjectOptionButtons().find((btn) => btn.textContent?.trim() === "Security Ops")!;
    await act(async () => {
      filteredSecurity.click();
    });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      trustPreset: "low_trust_review",
      authorizationPolicy: expect.objectContaining({
        trustBoundary: expect.objectContaining({
          mode: "low_trust_review",
          companyId: "company-1",
          projectIds: ["project-2"],
        }),
      }),
    }));
  });

  it("supports clearing the project boundary from both the selector and the Clear boundary button", async () => {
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
      projectCandidates: [{ id: "project-1", label: "Core", icon: "code", color: "#22c55e" }],
      issueCandidates: [],
      onChange,
    });

    await openProjectPicker(el);
    const noProjectOption = getProjectOptionButtons().find((btn) => btn.textContent?.trim() === "No project")!;
    await act(async () => {
      noProjectOption.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toMatchObject({
      trustPreset: "low_trust_review",
      authorizationPolicy: {
        trustPreset: "low_trust_review",
        trustBoundary: {
          mode: "low_trust_review",
          companyId: "company-1",
        },
      },
    });
    expect(onChange.mock.calls[0]![0].authorizationPolicy?.trustBoundary?.projectIds).toBeUndefined();

    const clearButton = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Clear boundary",
    );
    expect(clearButton).toBeTruthy();
    await act(async () => {
      clearButton!.click();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]![0]).toEqual(onChange.mock.calls[0]![0]);
  });

  it("respects loading, empty, and disabled states for the project selector", () => {
    const onChange = vi.fn();
    const loadingEl = renderSection({
      layout: "cards",
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: [],
      issueCandidates: [],
      candidatesLoading: true,
      onChange,
    });

    const loadingTrigger = getProjectTrigger(loadingEl)!;
    expect(loadingTrigger.disabled).toBe(true);
    expect(loadingTrigger.textContent).toContain("Loading…");

    act(() => root!.unmount());
    loadingEl.remove();

    const disabledEl = renderSection({
      layout: "cards",
      companyId: "company-1",
      disabled: true,
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: [{ id: "project-1", label: "Core" }],
      issueCandidates: [],
      onChange,
    });

    const disabledTrigger = getProjectTrigger(disabledEl)!;
    expect(disabledTrigger.disabled).toBe(true);
    expect(disabledTrigger.textContent).toContain("Select project");
  });

  it("supports keyboard selection in the project selector", async () => {
    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: [
        { id: "project-1", label: "Alpha", icon: "rocket" },
        { id: "project-2", label: "Beta", icon: "database" },
      ],
      issueCandidates: [],
      onChange,
    });

    await openProjectPicker(el);
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder="Search projects..."]')!;
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      authorizationPolicy: expect.objectContaining({
        trustBoundary: expect.objectContaining({
          projectIds: ["project-1"],
        }),
      }),
    }));
  });

  it("handles hundreds of projects with search and recent ordering within a linear read budget", async () => {
    const TOTAL = 400;
    const MAX_READS = TOTAL * 24;
    let reads = 0;

    localStorage.setItem("paperclip:recent-projects", JSON.stringify(["proj-0350", "proj-0120"]));

    const manyProjects = Array.from({ length: TOTAL }, (_, index) => {
      const padded = String(index).padStart(4, "0");
      const raw = {
        id: `proj-${padded}`,
        label: `Project ${padded}`,
        description: index === 399 ? "Needle target service" : `Workspace project ${padded}`,
        icon: index % 2 === 0 ? "flame" : null,
        color: index % 2 === 0 ? "var(--project-seed)" : null,
        visibility: index % 5 === 0 ? "private" : "company",
      };
      return new Proxy(raw, {
        get(target, prop, receiver) {
          if (typeof prop === "string") {
            reads += 1;
            if (reads > MAX_READS) {
              throw new Error(`TrustPresetSection exceeded project read budget (${reads} > ${MAX_READS})`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const onChange = vi.fn();
    const el = renderSection({
      layout: "cards",
      companyId: "company-1",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
      projectCandidates: manyProjects,
      issueCandidates: [],
      onChange,
    });

    await openProjectPicker(el);
    const initialButtons = getProjectOptionButtons();
    expect(initialButtons).toHaveLength(TOTAL + 1);
    expect(initialButtons.slice(0, 3).map((btn) => btn.textContent?.trim())).toEqual([
      "No project",
      "Project 0350",
      "Project 0120",
    ]);

    await typeProjectSearch("needle target");
    expect(getProjectOptionButtons().map((btn) => btn.textContent?.trim())).toEqual([
      "No project",
      "Project 0399",
    ]);

    const targetOption = getProjectOptionButtons().find((btn) => btn.textContent?.trim() === "Project 0399")!;
    await act(async () => {
      targetOption.click();
    });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      authorizationPolicy: expect.objectContaining({
        trustBoundary: expect.objectContaining({
          companyId: "company-1",
          projectIds: ["proj-0399"],
        }),
      }),
    }));
    expect(reads).toBeLessThanOrEqual(MAX_READS);
  });
});

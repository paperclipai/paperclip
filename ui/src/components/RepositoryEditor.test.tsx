// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectRepository } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as searchableSelect from "@/lib/searchable-select";
import { RepositoryEditor } from "./RepositoryEditor";
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const repo = (id: string): ProjectRepository => ({ id, fullName: `org/repo-${id}`, url: `https://github.com/org/repo-${id}`, private: false, connections: [] });
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); });

async function render(props: Partial<Parameters<typeof RepositoryEditor>[0]>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<RepositoryEditor selected={[]} onChange={() => {}} onRetry={() => {}} onConnect={() => {}} {...props} />); });
  cleanups.push(() => { act(() => root.unmount()); container.remove(); });
  return container;
}
const makeDefaultButtons = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].filter((button) => button.textContent === "Make default");

describe("RepositoryEditor default repo", () => {
  it("marks the default and lets the user pick another when there are 2+ repos", async () => {
    const onDefaultChange = vi.fn();
    const container = await render({ selected: [repo("1"), repo("2")], defaultId: "1", onDefaultChange });
    expect(container.textContent).toContain("Default");
    const buttons = makeDefaultButtons(container);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("aria-label")).toBe("Make org/repo-2 the default repo");
    await act(async () => { buttons[0].click(); });
    expect(onDefaultChange).toHaveBeenCalledWith("2");
  });

  it("shows no default controls for a single repo or without the props", async () => {
    const single = await render({ selected: [repo("1")], defaultId: "1", onDefaultChange: vi.fn() });
    expect(single.textContent).not.toContain("Default");
    expect(makeDefaultButtons(single)).toHaveLength(0);
    const uncontrolled = await render({ selected: [repo("1"), repo("2")] });
    expect(makeDefaultButtons(uncontrolled)).toHaveLength(0);
  });

  it("filters and ranks repositories accurately for partial and owner/repo queries", async () => {
    const available: ProjectRepository[] = [
      { id: "1", fullName: "cryppadotta/paperclip-ceo", url: "https://github.com/cryppadotta/paperclip-ceo", private: false, connections: ["Cryppadotta GitHub"] },
      { id: "2", fullName: "paperclipai/.github", url: "https://github.com/paperclipai/.github", private: false, connections: ["Paperclip GitHub"] },
      { id: "3", fullName: "paperclipai/agent-plugins", url: "https://github.com/paperclipai/agent-plugins", private: false, connections: ["Paperclip GitHub"] },
      { id: "4", fullName: "paperclipai/paperclip", url: "https://github.com/paperclipai/paperclip", private: false, connections: ["Paperclip GitHub"] },
      { id: "5", fullName: "paperclipai/paperclip-docs", url: "https://github.com/paperclipai/paperclip-docs", private: false, connections: ["Paperclip GitHub"] },
    ];
    const container = await render({ selected: [], available });

    const addBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Add GitHub repo"),
    )!;
    await act(async () => {
      addBtn.click();
    });

    const combobox = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    if (combobox.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        combobox.click();
      });
    }

    const searchInput = document.querySelector<HTMLInputElement>('input[placeholder="Search GitHub repos…"]')!;
    expect(searchInput).not.toBeNull();
    const readRepoOptions = () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .map((el) => el.textContent ?? "")
        .filter((text) => text.includes("/"))
        .map((text) => text.split("Paperclip GitHub")[0]!.split("Cryppadotta GitHub")[0]!.trim());

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "paperclip");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readRepoOptions()[0]).toBe("paperclipai/paperclip");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchInput,
        "paperclipai/paperclip",
      );
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readRepoOptions()).toEqual([
      "paperclipai/paperclip",
      "paperclipai/paperclip-docs",
    ]);
  });

  it("bounds repository search work linearly for a company-sized catalog", async () => {
    const repoCount = 200;
    const available: ProjectRepository[] = Array.from({ length: repoCount }, (_, index) => ({
      id: `repo-${index + 1}`,
      fullName: `org/service-${String(index + 1).padStart(3, "0")}`,
      url: `https://github.com/org/service-${String(index + 1).padStart(3, "0")}`,
      private: index % 3 === 0,
      connections: ["Work GitHub"],
    }));

    const MAX_MATCH_WORK = repoCount * 3;
    let matchWorkCount = 0;
    const originalScore = searchableSelect.scorePreparedProjectRepository;
    const scoreSpy = vi
      .spyOn(searchableSelect, "scorePreparedProjectRepository")
      .mockImplementation((prepared, query) => {
        matchWorkCount += 1;
        if (matchWorkCount > MAX_MATCH_WORK) {
          throw new Error(`Runaway RepositoryEditor search work: ${matchWorkCount} > ${MAX_MATCH_WORK}`);
        }
        return originalScore(prepared, query);
      });

    try {
      const container = await render({ selected: [], available });
      const addBtn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Add GitHub repo"),
      )!;
      await act(async () => {
        addBtn.click();
      });

      const combobox = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
      if (combobox.getAttribute("aria-expanded") !== "true") {
        await act(async () => {
          combobox.click();
        });
      }
      expect(matchWorkCount).toBe(0);

      const searchInput = document.querySelector<HTMLInputElement>('input[placeholder="Search GitHub repos…"]')!;
      for (const query of ["service-19", "service-199"]) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, query);
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }

      expect(matchWorkCount).toBe(repoCount * 2);
      expect(document.body.textContent).toContain("org/service-199");
    } finally {
      scoreSpy.mockRestore();
    }
  });
});

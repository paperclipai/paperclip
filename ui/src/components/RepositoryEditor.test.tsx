// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectRepository } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryEditor } from "./RepositoryEditor";
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
});

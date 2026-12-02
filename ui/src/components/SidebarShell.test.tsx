// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SidebarShell } from "./SidebarShell";

it("snaps the reserved width while keeping the full panel mounted for its exit", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (collapsed: boolean) => flushSync(() => {
    root.render(
      <SidebarShell open collapsed={collapsed} resizable rail={<button>Expand</button>}>
        <nav>Workspace navigation</nav>
      </SidebarShell>,
    );
  });

  try {
    render(false);
    const shell = container.firstElementChild as HTMLElement;
    const panel = shell.firstElementChild as HTMLElement;
    const separator = shell.querySelector('[role="separator"]')!;
    flushSync(() => separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(shell.style.width).toBe("256px");

    render(true);
    expect(shell.style.width).toBe("56px");
    expect(shell.firstElementChild).toBe(panel);
    expect(panel.style.width).toBe("256px");
    expect(panel.hasAttribute("inert")).toBe(true);
    expect(panel.hasAttribute("data-sidebar-slid-out")).toBe(true);
    expect(shell.querySelector('[role="separator"]')).toBeNull();
    expect(shell.querySelector("button")?.textContent).toBe("Expand");

    render(false);
    expect(shell.style.width).toBe("256px");
    expect(panel.hasAttribute("inert")).toBe(false);
    expect(panel.hasAttribute("data-sidebar-slid-out")).toBe(false);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
    localStorage.removeItem("paperclip.sidebar.width");
  }
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectAccessNotice, type ProjectAccessNoticeProps } from "./ProjectAccessNotice";

function renderNotice(props: ProjectAccessNoticeProps) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => {
    root.render(<ProjectAccessNotice {...props} />);
  });
  return {
    container,
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("ProjectAccessNotice", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("shows one-click approval for private_project when viewer can manage the visible project", () => {
    const onApprove = vi.fn();
    const rendered = renderNotice({
      agentName: "F500 CEO",
      projectName: "F500",
      reason: "private_project",
      hasVisibleProject: true,
      ready: false,
      canManage: true,
      canRetry: true,
      onApprove,
      onManage: vi.fn(),
      onRetry: vi.fn(),
    });
    cleanups.push(rendered.cleanup);
    const button = rendered.container.querySelector("button");
    expect(button?.textContent).toContain("Approve project access");
    act(() => {
      button?.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it("explains who can grant access without showing approval when viewer cannot manage the private project", () => {
    const rendered = renderNotice({
      agentName: "F500 CEO",
      projectName: "F500",
      reason: "private_project",
      hasVisibleProject: true,
      ready: false,
      canManage: false,
      canRetry: true,
      onApprove: undefined,
      onManage: vi.fn(),
      onRetry: vi.fn(),
    });
    cleanups.push(rendered.cleanup);
    expect(rendered.container.textContent).toContain("Ask the project owner, team lead, or an administrator");
    expect(rendered.container.querySelector("button")).toBeNull();
  });

  it("keeps hidden private source projects concealed and advises asking its owner or switching workspace", () => {
    const rendered = renderNotice({
      agentName: "F500 CEO",
      reason: "private_project",
      hasVisibleProject: false,
      ready: false,
      canManage: false,
      canRetry: true,
      onApprove: undefined,
      onManage: vi.fn(),
      onRetry: vi.fn(),
    });
    cleanups.push(rendered.cleanup);
    expect(rendered.container.textContent).toContain("selected workspace belongs to a private project");
    expect(rendered.container.textContent).toContain("choose a different workspace");
    expect(rendered.container.querySelector("button")).toBeNull();
  });
});

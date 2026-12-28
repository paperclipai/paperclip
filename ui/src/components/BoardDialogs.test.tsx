// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardDialogs } from "./BoardDialogs";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const mockDialogState = {
  newIssueOpen: false,
  newProjectOpen: false,
  newGoalOpen: false,
  newAgentOpen: false,
};

const mockDialogActions = {
  closeNewIssue: vi.fn(),
  closeNewProject: vi.fn(),
  closeNewGoal: vi.fn(),
  closeNewAgent: vi.fn(),
};

const newIssueRendered = vi.fn();

vi.mock("../context/DialogContext", () => ({
  useDialogState: () => mockDialogState,
  useDialogActions: () => mockDialogActions,
}));

vi.mock("./GitHubStarPrompt", () => ({
  GitHubStarPrompt: () => null,
}));

vi.mock("./NewIssueDialog", () => ({
  NewIssueDialog: () => {
    newIssueRendered();
    return <div data-testid="new-issue-dialog">New Issue Dialog</div>;
  },
}));

describe("BoardDialogs", () => {
  beforeEach(() => {
    mockDialogState.newIssueOpen = false;
    mockDialogState.newProjectOpen = false;
    mockDialogState.newGoalOpen = false;
    mockDialogState.newAgentOpen = false;
    newIssueRendered.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("defers mounting NewIssueDialog until newIssueOpen is requested, then renders it synchronously without a loading dialog", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<BoardDialogs />);
      });

      expect(newIssueRendered).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="new-issue-dialog"]')).toBeNull();

      mockDialogState.newIssueOpen = true;
      act(() => {
        root.render(<BoardDialogs />);
      });

      expect(document.body.textContent).not.toContain("Loading new task");
      expect(newIssueRendered).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="new-issue-dialog"]')).not.toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});

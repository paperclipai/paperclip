import { describe, expect, it } from "vitest";
import {
  activeRightTaskOwner,
  createRightTaskStack,
  popRightTaskStackOne,
  popRightTaskStackTo,
  pushRightTaskView,
  rightTaskBreadcrumbLabel,
} from "./right-task-types";

describe("right-task breadcrumb stack helpers", () => {
  it("starts with the root task entry and never pops past root", () => {
    const root = createRightTaskStack("PAP-302", "Fix webhook retry");
    expect(root).toHaveLength(1);
    expect(activeRightTaskOwner(root)).toEqual({ index: 0, taskRef: "PAP-302", title: "Fix webhook retry" });
    expect(popRightTaskStackOne(root)).toHaveLength(1);
    expect(popRightTaskStackTo(root, 0)).toHaveLength(1);
  });

  it("pushes sub-views, nested tasks, and nested sub-views while tracking active task owner", () => {
    let stack = createRightTaskStack("PAP-302", "Fix webhook retry");
    stack = pushRightTaskView(stack, "PAP-302", { kind: "subtasks", label: "Tasks" });
    expect(stack.map((e) => rightTaskBreadcrumbLabel(e))).toEqual(["PAP-302", "Tasks"]);
    expect(activeRightTaskOwner(stack).taskRef).toBe("PAP-302");

    stack = pushRightTaskView(stack, "PAP-302", { kind: "task", taskRef: "PAP-303", title: "Migration" });
    expect(stack.map((e) => rightTaskBreadcrumbLabel(e))).toEqual(["PAP-302", "Tasks", "PAP-303"]);
    expect(activeRightTaskOwner(stack).taskRef).toBe("PAP-303");

    stack = pushRightTaskView(stack, "PAP-303", { kind: "issue-document", documentKey: "plan", label: "Plan" });
    expect(stack.map((e) => rightTaskBreadcrumbLabel(e))).toEqual(["PAP-302", "Tasks", "PAP-303", "Plan"]);
    expect(activeRightTaskOwner(stack).taskRef).toBe("PAP-303");

    const backToTasks = popRightTaskStackTo(stack, 1);
    expect(backToTasks.map((e) => rightTaskBreadcrumbLabel(e))).toEqual(["PAP-302", "Tasks"]);
    expect(activeRightTaskOwner(backToTasks).taskRef).toBe("PAP-302");
  });

  it("unwinds cycles when opening a task already in the stack by ref or alias", () => {
    const aliases = new Map<string, string[]>([
      ["PAP-302", ["PAP-302", "uuid-302"]],
      ["uuid-302", ["PAP-302", "uuid-302"]],
    ]);
    let stack = createRightTaskStack("PAP-302", "Fix webhook retry");
    stack = pushRightTaskView(stack, "PAP-302", { kind: "task", taskRef: "PAP-303", title: "Child" }, aliases);
    expect(stack).toHaveLength(2);

    stack = pushRightTaskView(stack, "PAP-303", { kind: "task", taskRef: "uuid-302", title: "Fix webhook retry" }, aliases);
    expect(stack).toHaveLength(1);
    expect(stack[0]?.ownerTaskRef).toBe("PAP-302");
  });

  it("updates top workspace-file entry in place when line changes", () => {
    let stack = createRightTaskStack("PAP-302");
    stack = pushRightTaskView(stack, "PAP-302", {
      kind: "workspace-file",
      label: "retry.ts",
      path: "src/retry.ts",
      workspace: "auto",
      projectId: null,
      workspaceId: null,
      line: 12,
      column: null,
    });
    stack = pushRightTaskView(stack, "PAP-302", {
      kind: "workspace-file",
      label: "retry.ts",
      path: "src/retry.ts",
      workspace: "auto",
      projectId: null,
      workspaceId: null,
      line: 48,
      column: 3,
    });
    expect(stack).toHaveLength(2);
    expect(stack[1]?.view).toMatchObject({ kind: "workspace-file", line: 48, column: 3 });
  });

  it("uses resolved identifier or title for UUID task refs", () => {
    const uuid = "33333333-3333-4333-8333-333333333333";
    const stack = createRightTaskStack(uuid, "Untracked task");
    expect(rightTaskBreadcrumbLabel(stack[0]!)).toBe("Untracked task");
    const resolved = new Map([[uuid, { id: uuid, identifier: "PAP-99", title: "Untracked task" }]]);
    expect(rightTaskBreadcrumbLabel(stack[0]!, resolved)).toBe("PAP-99");
  });
});

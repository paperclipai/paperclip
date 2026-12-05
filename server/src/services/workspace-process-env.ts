import { projectInheritedExecutionEnv } from "@paperclipai/adapter-utils/inherited-env";

/** Closed host context plus credentials explicitly authorized for this operation. */
export function workspaceProcessEnv(
  explicit: NodeJS.ProcessEnv = {},
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...projectInheritedExecutionEnv(inherited), ...explicit };
}

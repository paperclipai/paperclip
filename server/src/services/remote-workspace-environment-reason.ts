// Dependency-free so run-failure reporting and recovery notices can classify
// this outcome without loading the remote workspace graph.

/** The task's saved workspace is in remote storage that the run's environment cannot use. */
export const REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE = "remote_workspace_environment_incompatible";

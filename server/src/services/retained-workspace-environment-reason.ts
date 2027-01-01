// Dependency-free so run-failure reporting and recovery notices can classify
// this outcome without loading the plugin and workspace graph.

/** The task's saved plugin workspace is kept in another environment than the run's. */
export const RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE = "retained_workspace_environment_incompatible";

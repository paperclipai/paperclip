/**
 * Failure codes for plugin-provided Runner execution (`environmentTask`) RPC errors.
 * Kept in a zero-dependency module so recovery, continuation, and runtime layers
 * can share them without circular imports.
 */
export const PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE = "plugin_task_operation_unavailable" as const;
export const PLUGIN_TASK_OPERATION_FAILED_CODE = "plugin_task_operation_failed" as const;

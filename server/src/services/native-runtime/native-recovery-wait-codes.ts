// Dependency-free failure codes shared by native recovery modules. Keep this a
// leaf: checkpoint readers import it, and those readers are also loaded by
// standalone tools that must not pull in the heartbeat service graph.
import { REVIEWED_CHAT_BINDING_NOT_READY } from "../reviewed-chat-binding-diagnostics.js";

export const NATIVE_RETAINED_OWNER_WAIT = "native_controller_recovery_waiting_for_owner";
export const NATIVE_AGENT_DIRECTORY_BUSY_WAIT = "agent_directory_operation_busy";
export const NATIVE_REVIEWED_CHAT_BINDING_WAIT = REVIEWED_CHAT_BINDING_NOT_READY;
export const NATIVE_PLUGIN_TASK_CLEANUP_WAIT = "plugin_runner_task_cleanup_pending";
/** Same-run waits a resumed native run can meet during preparation, before it
 * reaches its Runner. None of them leaves provider work behind. */
export const NATIVE_PREPARATION_WAIT_CODES: ReadonlySet<string> = new Set([
  NATIVE_AGENT_DIRECTORY_BUSY_WAIT,
  NATIVE_REVIEWED_CHAT_BINDING_WAIT,
  NATIVE_PLUGIN_TASK_CLEANUP_WAIT,
]);

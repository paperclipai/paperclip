export const TASK_COLLECTION_PAINTED_EVENT = "paperclip:task-collection-painted";

/** Window property holding a hard load's early chat bootstrap fetch: `{ ref, promise }`. */
export const EARLY_CHAT_BOOTSTRAP_GLOBAL = "__PAPERCLIP_EARLY_CHAT_BOOTSTRAP__";

/** Window property holding a hard load's early agent chat bootstrap fetch: `{ prefix, agentRef, startedAt, promise }`. */
export const EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL = "__PAPERCLIP_EARLY_AGENT_CHAT_BOOTSTRAP__";

/** Window property holding a hard load's early Mine snapshot fetch: `{ prefix, startedAt, promise }`. */
export const EARLY_MINE_BOOTSTRAP_GLOBAL = "__PAPERCLIP_EARLY_MINE_BOOTSTRAP__";

/** Window property holding a hard load's early `/api/health` fetch: `{ startedAt, promise }`. */
export const EARLY_HEALTH_BOOTSTRAP_GLOBAL = "__PAPERCLIP_EARLY_HEALTH_BOOTSTRAP__";

/** Window property holding a hard load's early `/api/auth/get-session` fetch: `{ startedAt, promise }`. */
export const EARLY_SESSION_BOOTSTRAP_GLOBAL = "__PAPERCLIP_EARLY_SESSION_BOOTSTRAP__";

/** Production non-blocking task/chat timer tools; scheduling and wake delivery belong to Paperclip. */

const labelMaxLength = 200;
const promptMaxLength = 2000;
const timezoneMaxLength = 100;

const scheduleTimerDescription =
  "Schedule a non-blocking one-shot timer on this chat or task (reminders, follow-ups, delayed actions). Finish the turn normally (done); Paperclip wakes you at fireAt with issue_timer_due.";

const listTaskTimersDescription =
  "List timers on the current chat or task.";

const cancelTaskTimerDescription =
  "Cancel a scheduled timer on the current chat or task by timerId.";

export const scheduleTimerInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["idempotencyKey", "fireAt", "label", "prompt"],
  properties: {
    taskId: { type: "string" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 240 },
    fireAt: { type: "string", description: "Future ISO-8601 UTC timestamp." },
    label: { type: "string", minLength: 1, maxLength: labelMaxLength },
    prompt: { type: "string", minLength: 1, maxLength: promptMaxLength },
    timezone: { type: ["string", "null"], minLength: 1, maxLength: timezoneMaxLength },
  },
} as const;

export const listTaskTimersInputSchema = {
  type: "object",
  additionalProperties: false,
  required: [],
  properties: {
    taskId: { type: "string" },
    includeCompleted: { type: "boolean" },
  },
} as const;

export const cancelTaskTimerInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["idempotencyKey", "timerId"],
  properties: {
    taskId: { type: "string" },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 240 },
    timerId: { type: "string", minLength: 1 },
  },
} as const;

export const scheduleTimerAction = {
  id: "schedule_timer",
  canonical: {
    operationId: "schedule_timer",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "wake_scheduling",
    requiredClaims: [],
    taskModes: ["standard"],
    sideEffectClass: "task_write",
    idempotency: "required",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "issueTimerService.schedule",
    prpEvidence: "Transactional persisted non-blocking issue timer, audit activity and idempotent run receipt.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: { title: "Schedule task timer", description: scheduleTimerDescription, note: null },
  examples: {
    call: {
      operationId: "schedule_timer",
      input: {
        idempotencyKey: "remind-routine-private",
        fireAt: "2030-01-01T22:00:00Z",
        label: "Remind to switch routine to Private",
        prompt: "Check whether the routine is still public and remind the user to switch it to Private.",
      },
    },
    scenarioCall: null,
    success: {
      ok: true,
      operationId: "schedule_timer",
      result: {
        taskId: "task-1",
        timer: {
          id: "timer-1",
          status: "scheduled",
          fireAt: "2030-01-01T22:00:00Z",
          label: "Remind to switch routine to Private",
        },
        replayed: false,
      },
    },
  },
  live: {
    order: 52,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "schedule_timer",
      version: 1,
      title: "Schedule task timer",
      description: scheduleTimerDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard"],
      inputSchema: scheduleTimerInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

export const listTaskTimersAction = {
  id: "list_task_timers",
  canonical: {
    operationId: "list_task_timers",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "wake_scheduling",
    requiredClaims: [],
    taskModes: ["standard"],
    sideEffectClass: "read",
    idempotency: "none",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "issueTimerService.listForIssue",
    prpEvidence: "Company-scoped read of scheduled and historical issue timers.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: { title: "List task timers", description: listTaskTimersDescription, note: null },
  examples: {
    call: { operationId: "list_task_timers", input: {} },
    scenarioCall: null,
    success: {
      ok: true,
      operationId: "list_task_timers",
      result: {
        taskId: "task-1",
        timers: [],
      },
    },
  },
  live: {
    order: 53,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "list_task_timers",
      version: 1,
      title: "List task timers",
      description: listTaskTimersDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard"],
      inputSchema: listTaskTimersInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

export const cancelTaskTimerAction = {
  id: "cancel_task_timer",
  canonical: {
    operationId: "cancel_task_timer",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "wake_scheduling",
    requiredClaims: [],
    taskModes: ["standard"],
    sideEffectClass: "task_write",
    idempotency: "required",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "issueTimerService.cancel",
    prpEvidence: "Transactional timer cancellation, audit activity and idempotent run receipt.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: { title: "Cancel task timer", description: cancelTaskTimerDescription, note: null },
  examples: {
    call: {
      operationId: "cancel_task_timer",
      input: {
        idempotencyKey: "cancel-timer-1",
        timerId: "timer-1",
      },
    },
    scenarioCall: null,
    success: {
      ok: true,
      operationId: "cancel_task_timer",
      result: {
        taskId: "task-1",
        timer: {
          id: "timer-1",
          status: "cancelled",
        },
        replayed: false,
      },
    },
  },
  live: {
    order: 54,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "cancel_task_timer",
      version: 1,
      title: "Cancel task timer",
      description: cancelTaskTimerDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard"],
      inputSchema: cancelTaskTimerInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

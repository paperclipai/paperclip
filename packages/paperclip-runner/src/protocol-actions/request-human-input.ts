import { questionPayloadSchema } from "./question-payload-schema.js";

export const REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH = 240;
export const REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH = 1000;
export const REQUEST_HUMAN_INPUT_DECISION_VIEW_DESCRIPTION_SUFFIX =
  ' For multi-item reviews or inline edits (copy, replies, visual picks, diffs, budgets), use interactionKind="decision_view" with payload={html, data?, media?, submitLabel?} using .pv-* classes, var(--pv-*) tokens, and window.paperclip.setDraft({ value, summary, valid }).';

export function withInteractiveDecisionViewRequestHumanInput<
  T extends { readonly description: string; readonly inputSchema: object },
>(descriptor: T, enabled: boolean): T {
  if (!enabled) return descriptor;
  const schema = descriptor.inputSchema as Record<string, unknown>;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return descriptor;
  const interactionKind = (properties as Record<string, unknown>).interactionKind;
  if (!interactionKind || typeof interactionKind !== "object" || Array.isArray(interactionKind)) return descriptor;
  const existingEnum = (interactionKind as { enum?: readonly unknown[] }).enum;
  if (!Array.isArray(existingEnum)) return descriptor;
  const nextEnum = existingEnum.includes("decision_view")
    ? existingEnum
    : [...existingEnum, "decision_view"];
  const nextDescription = descriptor.description.includes(REQUEST_HUMAN_INPUT_DECISION_VIEW_DESCRIPTION_SUFFIX)
    ? descriptor.description
    : `${descriptor.description}${REQUEST_HUMAN_INPUT_DECISION_VIEW_DESCRIPTION_SUFFIX}`;
  return {
    ...descriptor,
    description: nextDescription,
    inputSchema: {
      ...schema,
      properties: {
        ...(properties as Record<string, unknown>),
        interactionKind: {
          ...(interactionKind as Record<string, unknown>),
          enum: nextEnum,
        },
      },
    },
  };
}

const examplePullRequestHead = "0123456789abcdef0123456789abcdef01234567";

export const requestHumanInputExamples = {
  questions: {
    idempotencyKey: "preference-v1",
    interactionKind: "questions",
    title: "Choose a preference",
    prompt: "Which preference should I use?",
    continuationPolicy: "wake_assignee",
    payload: {
      version: 1,
      questionSet: {
        schema: "paperclip.question_set.v1",
        questions: [{ id: "preference", prompt: "Your preference?", required: true, answerMode: "text" }],
      },
    },
  },
  confirmation: {
    idempotencyKey: "confirm-change-v1",
    interactionKind: "confirmation",
    title: "Confirm change",
    prompt: "Proceed with the proposed change?",
    continuationPolicy: "wake_assignee_on_accept",
  },
  pullRequestConfirmation: {
    idempotencyKey: "review-example-project-pr-42",
    interactionKind: "confirmation",
    title: "Review pull request",
    prompt: `Review example/project #42 at commit ${examplePullRequestHead}. Confirm this revision or request changes.`,
    continuationPolicy: "wake_assignee",
    payload: {
      target: {
        type: "custom",
        key: "example/project#42",
        label: "example/project #42",
        href: "https://github.com/example/project/pull/42",
        revisionId: examplePullRequestHead,
      },
    },
  },
} as const;

const requestHumanInputDescription = "For private project repository setup, use interactionKind=project_git_authorization with payload={projectId}. This asks the person to choose an existing GitHub connection in an authorization card and resumes work after consent. Agents cannot grant themselves standing access. Create a durable human question or approval card on the current Paperclip task bound to this run; Paperclip renders it and authenticates the response. Use questions with continuationPolicy='wake_assignee' when an answer is needed, including otherwise tool-free chat turns. Supply a stable idempotencyKey and reuse it on retries. When you need several inputs that do not depend on each other's answers, ask them together in one questions card (one questionSet) instead of one card per question; ask a follow-up card only when it depends on an earlier answer. If the user asks for one question at a time, ask only the next unanswered question and wait for its real answer. Never fabricate answers or treat ambiguous clarification as approval. For an ordinary confirmation or checkbox card, record a clear user chat answer with call_api POST /api/issues/{id}/interactions/{interactionId}/resolve-from-comment, using the source commentId and decision (accept/reject), plus explicit selectedOptionIds for checkbox acceptance. Existing resolver permissions still apply; governed tool, secret, and connection approvals are excluded. Question forms retain their dedicated answer workflow. Preserve existing review gates. Call this tool before claiming a question was asked; if creation fails, report the failure. Do not fabricate answer links or Markdown buttons, post duplicate cards, or use call_api to create the card. Use one complete payload.questionSet for text and choice questions. Paperclip generates compatibility questions; see the payload schema for formats."
  + " Example inputs (the keys shown are illustrative; choose your own stable idempotencyKey for each request and reuse it on retries). Questions: "
  + JSON.stringify(requestHumanInputExamples.questions)
  + " Confirmation: " + JSON.stringify(requestHumanInputExamples.confirmation)
  + " Pull request confirmation: " + JSON.stringify(requestHumanInputExamples.pullRequestConfirmation);

/** Canonical definition and documentation for `request_human_input`. */
export const requestHumanInputAction = {
  "id": "request_human_input",
  "canonical": {
    "operationId": "request_human_input",
    "surfaces": [
      "scenario",
      "live"
    ],
    "placement": "always_agent_tool",
    "optionalGroup": null,
    "requiredClaims": [],
    "taskModes": [
      "standard",
      "planning",
      "ask",
      "skill_test"
    ],
    "sideEffectClass": "task_write",
    "idempotency": "required",
    "disabledByDefault": false,
    "realBindingStatus": "live_codex",
    "realServiceBinding": "unbound",
    "prpEvidence": "semantic-operation item event plus active-task state diff, work-assessment, and issue-status-decision events",
    "prpBindingStatus": "audit_pending",
    "legacyAliases": []
  },
  "documentation": {
    "title": "Request structured human input",
    "description": requestHumanInputDescription,
    "note": null
  },
  "examples": {
    "call": {
      "operationId": "request_human_input",
      "input": {
        "idempotencyKey": "example",
        "interactionKind": "confirmation",
        "title": "example",
        "prompt": "example",
        "continuationPolicy": "none"
      }
    },
    "scenarioCall": {
      "operationId": "request_human_input",
      "idempotencyKey": "example",
      "input": {
        "interactionKind": "confirmation",
        "title": "example",
        "prompt": "example",
        "continuationPolicy": "none"
      }
    },
    "success": {
      "ok": true,
      "operationId": "request_human_input",
      "result": {
        "commandId": "example",
        "disposition": "applied",
        "stateRevision": 1,
        "entityRefs": [
          "example"
        ],
        "scheduledWakeIds": [
          "example"
        ]
      }
    }
  },
  "live": {
    "order": 8,
    "descriptor": {
      "schema": "paperclip.semantic-tool.v1",
      "operationId": "request_human_input",
      "version": 1,
      "title": "Request structured human input",
      "description": requestHumanInputDescription,
      "exposure": "always",
      "requiredClaims": [],
      "allowedModes": [
        "standard",
        "planning",
        "ask",
        "skill_test"
      ],
      "inputSchema": {
        "type": "object",
        "properties": {
          "idempotencyKey": {
            "type": "string",
            "description": "Caller-stable retry key.",
            "minLength": 1,
            "maxLength": 240
          },
          "interactionKind": {
            "enum": [
              "confirmation",
              "project_git_authorization",
              "checkbox",
              "questions",
              "suggest_tasks",
              "item_verdicts"
            ]
          },
          "title": {
            "type": "string",
            "description": "Interaction card title.",
            "minLength": 1,
            "maxLength": REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH
          },
          "prompt": {
            "type": "string",
            "description": "Question or decision prompt.",
            "minLength": 1,
            "maxLength": REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH
          },
          "payload": questionPayloadSchema,
          "resolverPolicy": {
            "const": "human_only",
            "description": "Optionally require an authenticated human response for confirmations, checkboxes, or item_verdicts. Disallowed for interactionKind \"questions\" (omit resolverPolicy for questions). Required output-quality bindings also enforce this server-side."
          },
          "targetRevisionId": {
            "type": [
              "string",
              "null"
            ],
            "description": "Optional bound document revision.",
            "maxLength": 20000
          },
          "continuationPolicy": {
            "enum": [
              "none",
              "wake_assignee",
              "wake_assignee_on_accept"
            ]
          }
        },
        "required": [
          "idempotencyKey",
          "interactionKind",
          "title",
          "prompt",
          "continuationPolicy"
        ],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "commandId": {
            "type": "string",
            "description": "Stable command identifier.",
            "minLength": 1,
            "maxLength": 200
          },
          "disposition": {
            "enum": [
              "applied",
              "duplicate"
            ]
          },
          "stateRevision": {
            "type": "integer",
            "minimum": 0
          },
          "entityRefs": {
            "type": "array",
            "description": "Entities affected by the operation.",
            "items": {
              "type": "string",
              "minLength": 1
            },
            "maxItems": 200,
            "uniqueItems": true
          },
          "scheduledWakeIds": {
            "type": "array",
            "description": "Wake identifiers scheduled by the operation.",
            "items": {
              "type": "string",
              "minLength": 1
            },
            "maxItems": 200,
            "uniqueItems": true
          }
        },
        "required": [
          "commandId",
          "disposition",
          "stateRevision",
          "entityRefs",
          "scheduledWakeIds"
        ],
        "additionalProperties": false
      }
    }
  },
  "scenario": {
    "order": 11,
    "successExample": {
      "schema": "paperclip.capability.tool-result.v1",
      "ok": true,
      "operationId": "request_human_input",
      "operationResultId": "example-result",
      "value": {
        "commandId": "example",
        "disposition": "applied",
        "stateRevision": 1,
        "entityRefs": ["example"],
        "scheduledWakeIds": ["example"]
      },
      "commandResult": null,
      "authorization": {}
    },
    "descriptor": {
      "operationId": "request_human_input",
      "version": 1,
      "title": "Request human input",
      "description": "Create a typed confirmation, checkbox, question, task suggestion, or item-verdict request.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "interactionKind": {
            "type": "string",
            "enum": [
              "confirmation",
              "project_git_authorization",
              "checkbox",
              "questions",
              "suggest_tasks",
              "item_verdicts"
            ]
          },
          "title": {
            "type": "string",
            "minLength": 1
          },
          "prompt": {
            "type": "string",
            "minLength": 1
          },
          "payload": questionPayloadSchema,
          "targetRevisionId": {
            "oneOf": [
              {
                "type": "string",
                "minLength": 1
              },
              {
                "type": "null"
              }
            ]
          },
          "continuationPolicy": {
            "type": "string",
            "enum": [
              "none",
              "wake_assignee",
              "wake_assignee_on_accept"
            ]
          }
        },
        "required": [
          "interactionKind",
          "title",
          "prompt",
          "continuationPolicy"
        ],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "schema": {
            "type": "string",
            "enum": [
              "paperclip.capability.tool-result.v1"
            ]
          },
          "ok": {
            "type": "boolean"
          },
          "operationId": {
            "type": "string",
            "minLength": 1
          },
          "operationResultId": {
            "type": "string",
            "minLength": 1
          },
          "value": {},
          "commandResult": {},
          "authorization": {}
        },
        "required": [
          "schema",
          "ok",
          "operationId",
          "operationResultId",
          "value",
          "commandResult",
          "authorization"
        ],
        "additionalProperties": false
      },
      "disposition": "always_agent_tool",
      "optionalGroup": null,
      "requiredClaims": [],
      "taskModes": [
        "standard",
        "planning",
        "ask",
        "skill_test"
      ],
      "sideEffectClass": "task_write",
      "idempotency": "required",
      "redaction": [],
      "mockCommandMapping": {
        "kind": "semantic_command",
        "commandKind": "request_human_input"
      }
    }
  }
} as const;

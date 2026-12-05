/** Canonical definition and documentation for `report_progress`. */
export const reportProgressAction = {
  "id": "report_progress",
  "canonical": {
    "operationId": "report_progress",
    "surfaces": [
      "scenario",
      "live"
    ],
    "placement": "always_agent_tool",
    "optionalGroup": null,
    "requiredClaims": [],
    "taskModes": [
      "standard",
      "ask",
      "planning",
      "skill_test"
    ],
    "sideEffectClass": "task_write",
    "idempotency": "required",
    "disabledByDefault": false,
    "realBindingStatus": "live_codex",
    "realServiceBinding": "unbound",
    "prpEvidence": "semantic-operation item event plus active-task state diff, work-assessment, and issue-status-decision events",
    "prpBindingStatus": "audit_pending",
    "legacyAliases": [
      "mcp:paperclipAddComment"
    ]
  },
  "documentation": {
    "title": "Report durable progress",
    "description": "Append a durable progress comment to the active task.",
    "note": null
  },
  "examples": {
    "call": {
      "operationId": "report_progress",
      "input": {
        "idempotencyKey": "example",
        "body": "example"
      }
    },
    "scenarioCall": {
      "operationId": "report_progress",
      "idempotencyKey": "example",
      "input": {
        "body": "example"
      }
    },
    "success": {
      "ok": true,
      "operationId": "report_progress",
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
    "order": 5,
    "descriptor": {
      "schema": "paperclip.semantic-tool.v1",
      "operationId": "report_progress",
      "version": 1,
      "title": "Report durable progress",
      "description": "Append a durable progress comment to the active task.",
      "exposure": "always",
      "requiredClaims": [],
      "allowedModes": [
        "standard",
        "ask",
        "planning",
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
          "body": {
            "type": "string",
            "description": "Multiline progress update. Fenced ```json schema=<name>@<version> blocks in body are automatically extracted and validated against company and built-in JSON schemas.",
            "minLength": 1,
            "maxLength": 20000
          },
          "kvLabels": {
            "type": "array",
            "description": "Optional key-value metadata attached to the progress comment (max 64 entries). Keys must match ^[a-z0-9][a-z0-9_.-]{0,63}$ and cannot start with 'paperclip.'.",
            "maxItems": 64,
            "items": {
              "type": "object",
              "properties": {
                "key": {
                  "type": "string",
                  "pattern": "^[a-z0-9][a-z0-9_.-]{0,63}$",
                  "minLength": 1,
                  "maxLength": 64
                },
                "value": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 256
                }
              },
              "required": [
                "key",
                "value"
              ],
              "additionalProperties": false
            }
          },
          "schemaBlocks": {
            "type": "array",
            "description": "Optional structured <name>@<version> blocks validated against company or built-in JSON schemas.",
            "maxItems": 64,
            "items": {
              "type": "object",
              "properties": {
                "schema": {
                  "type": "string",
                  "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$",
                  "minLength": 1,
                  "maxLength": 64,
                  "description": "Schema name without @version (for example 'test-report')."
                },
                "version": {
                  "type": "integer",
                  "minimum": 1,
                  "description": "Positive integer schema version (for example 1)."
                },
                "dataJson": {
                  "type": "string",
                  "minLength": 2,
                  "maxLength": 65536,
                  "description": "JSON-encoded object matching the schema."
                }
              },
              "required": [
                "schema",
                "version",
                "dataJson"
              ],
              "additionalProperties": false
            }
          }
        },
        "required": [
          "idempotencyKey",
          "body"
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
    "order": 5,
    "successExample": {
      "schema": "paperclip.capability.tool-result.v1",
      "ok": true,
      "operationId": "report_progress",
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
      "operationId": "report_progress",
      "version": 1,
      "title": "Report progress",
      "description": "Append a durable progress update to the active task.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "body": {
            "type": "string",
            "minLength": 1
          },
          "kvLabels": {
            "type": "array",
            "maxItems": 64,
            "items": {
              "type": "object",
              "properties": {
                "key": {
                  "type": "string",
                  "pattern": "^[a-z0-9][a-z0-9_.-]{0,63}$",
                  "minLength": 1,
                  "maxLength": 64
                },
                "value": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 256
                }
              },
              "required": [
                "key",
                "value"
              ],
              "additionalProperties": false
            }
          },
          "schemaBlocks": {
            "type": "array",
            "maxItems": 64,
            "items": {
              "type": "object",
              "properties": {
                "schema": {
                  "type": "string",
                  "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$",
                  "minLength": 1,
                  "maxLength": 64
                },
                "version": {
                  "type": "integer",
                  "minimum": 1
                },
                "dataJson": {
                  "type": "string",
                  "minLength": 2,
                  "maxLength": 65536
                }
              },
              "required": [
                "schema",
                "version",
                "dataJson"
              ],
              "additionalProperties": false
            }
          }
        },
        "required": [
          "body"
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
        "ask",
        "planning",
        "skill_test"
      ],
      "sideEffectClass": "task_write",
      "idempotency": "required",
      "redaction": [],
      "mockCommandMapping": {
        "kind": "semantic_command",
        "commandKind": "report_progress"
      }
    }
  }
} as const;

/** Canonical definition and documentation for `finish_task`. */
export const finishTaskAction = {
  "id": "finish_task",
  "canonical": {
    "operationId": "finish_task",
    "surfaces": [
      "scenario",
      "live"
    ],
    "placement": "always_agent_tool",
    "optionalGroup": null,
    "requiredClaims": [],
    "taskModes": [
      "standard",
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
    "title": "Finish active task",
    "description": "Finish the active task with a durable summary.",
    "note": null
  },
  "examples": {
    "call": {
      "operationId": "finish_task",
      "input": {
        "idempotencyKey": "example",
        "summary": "example"
      }
    },
    "scenarioCall": {
      "operationId": "finish_task",
      "idempotencyKey": "example",
      "input": {
        "summary": "example"
      }
    },
    "success": {
      "ok": true,
      "operationId": "finish_task",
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
    "order": 10,
    "descriptor": {
      "schema": "paperclip.semantic-tool.v1",
      "operationId": "finish_task",
      "version": 1,
      "title": "Finish active task",
      "description": "Finish the active task with a durable summary.",
      "exposure": "always",
      "requiredClaims": [],
      "allowedModes": [
        "standard",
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
          "summary": {
            "type": "string",
            "description": "Completion summary.",
            "minLength": 1,
            "maxLength": 20000
          },
          "output": {
            "type": "object",
            "description": "Optional structured JSON object output for the completed task. When the task defines resultSchemaRef (<name>@<version>), output is validated against that schema and saved on the task's schemaBlocks.",
            "additionalProperties": true
          },
          "schemaBlocks": {
            "type": "array",
            "description": "Optional explicit structured <name>@<version> blocks validated against company or built-in JSON schemas.",
            "maxItems": 32,
            "items": {
              "oneOf": [
                {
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
                },
                {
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
                    "data": {
                      "type": "object",
                      "description": "Structured JSON object payload matching the schema.",
                      "additionalProperties": true
                    }
                  },
                  "required": [
                    "schema",
                    "version",
                    "data"
                  ],
                  "additionalProperties": false
                }
              ]
            }
          }
        },
        "required": [
          "idempotencyKey",
          "summary"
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
    "order": 7,
    "successExample": {
      "schema": "paperclip.capability.tool-result.v1",
      "ok": true,
      "operationId": "finish_task",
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
      "operationId": "finish_task",
      "version": 1,
      "title": "Finish task",
      "description": "Finish the active task with a durable completion summary.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "minLength": 1
          },
          "output": {
            "type": "object",
            "additionalProperties": true
          },
          "schemaBlocks": {
            "type": "array",
            "maxItems": 32,
            "items": {
              "oneOf": [
                {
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
                },
                {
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
                    "data": {
                      "type": "object",
                      "additionalProperties": true
                    }
                  },
                  "required": [
                    "schema",
                    "version",
                    "data"
                  ],
                  "additionalProperties": false
                }
              ]
            }
          }
        },
        "required": [
          "summary"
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
        "skill_test"
      ],
      "sideEffectClass": "task_write",
      "idempotency": "required",
      "redaction": [],
      "mockCommandMapping": {
        "kind": "semantic_command",
        "commandKind": "finish_task"
      }
    }
  }
} as const;

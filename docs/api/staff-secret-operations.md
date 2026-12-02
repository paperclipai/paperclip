# Scoped staff secret operations

`POST /api/companies/:companyId/staff-secret-operations` lets an assigned agent
perform a limited credential operation under a human-approved board request.
No operation is authorized by default. This does not grant access to secret values.
The existing secret proposal API is the only input for protected material.

Create a `request_board_approval` with these payload fields. The person who will
be responsible for the run must approve the request through the board. Each
scope names one company (the approval's company), task, operator, target and slot.
Use a separate approval for each slot. These are data fields, not server defaults.

```json
{
  "proposalDocumentRevisionId": "<approved-document-revision-uuid>",
  "staffSecretScope": {
    "requesterUserId": "<approving-user-id>",
    "operatorAgentId": "<operator-agent-uuid>",
    "targetAgentId": "<target-agent-uuid>",
    "issueId": "<assigned-task-uuid>",
    "serviceId": "example-service",
    "secretKey": "example_staff_token",
    "alias": "access.SERVICE_TOKEN",
    "operations": ["create", "rotate", "recover", "bind", "disable", "unbind", "audit"],
    "expiresAt": "<UTC-expiry-in-ISO-8601-format>"
  }
}
```

Send an operation body with `operationId`, `issueId`, `approvalId`,
`decisionRevision`, `operation`, `targetAgentId`, `alias`, `expectedVersion`,
and `expectedBindingId`. IDs must be UUIDs. Use a fresh `operationId` for each
new operation. `expectedVersion` is zero for an empty slot. `expectedBindingId`
is null when no binding exists. Values must match current state for mutations.
`decisionRevision` must match the approval's `proposalDocumentRevisionId`.

For `create`, `rotate` and `recover`, also send
`source: { "kind": "proposal", "proposalId": "<proposal-uuid>" }`.
The native encrypted secret proposal must be pending and unexpired. Its name
and key must match the approved slot. It must come from the same agent, task
and current run. Plaintext in the operation body is rejected.

The operator must use a normal agent JWT from an active run on its assigned,
in-progress task. The run's responsible person must match the scope and the
human approver. A board session, agent API key, scoped task key or MCP token
cannot call this operation. Target agents must be in the same company.
Paused or terminated targets cannot receive new values or bindings.

The service uses the local encrypted provider. A slot cannot take over another
approval's secret or replace an unrelated adapter setting. Bind uses a latest
secret reference at the approved alias. Disable must precede unbind. Recover
requires a disabled, unbound slot and fresh material. Rotate and recover reject
previously used material and revoke earlier versions. Configuration updates
preserve unrelated fields. All database changes and the metadata receipt commit
in one transaction.

Retry the same operation ID with the same body after an uncertain response.
Current authorization is checked before a receipt is replayed. A changed body
returns 409. Responses and audit receipts contain metadata only. Dependency
failures return a fixed 503 message without raw provider or database details.
The HTTP logging policy treats this route as secret-sensitive.

This endpoint does not read environment values or return credentials. Use the
existing authorized secret consumer to use a bound credential.

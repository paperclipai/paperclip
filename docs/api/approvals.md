---
title: Approvals
summary: Approval workflow endpoints
---

Approvals gate certain actions (agent hiring, CEO strategy) behind board review.

## List Approvals

```
GET /api/companies/{companyId}/approvals
```

Query parameters:

| Param | Description |
|-------|-------------|
| `status` | Filter by status (e.g. `pending`) |

## Get Approval

```
GET /api/approvals/{approvalId}
```

Returns approval details including type, status, payload, and decision notes.

## Create Approval Request

```
POST /api/companies/{companyId}/approvals
{
  "type": "approve_ceo_strategy",
  "requestedByAgentId": "{agentId}",
  "payload": { "plan": "Strategic breakdown..." }
}
```

## Create Hire Request

```
POST /api/companies/{companyId}/agent-hires
{
  "name": "Marketing Analyst",
  "role": "researcher",
  "reportsTo": "{managerAgentId}",
  "capabilities": "Market research",
  "budgetMonthlyCents": 5000
}
```

Creates a draft agent and a linked `hire_agent` approval.

### Hire Approval Payload Fields

The `hire_agent` approval payload includes two fields that describe what the board approves.

`instructionsDigest` names the instruction files the server wrote for the new agent:

```json
{
  "instructionsDigest": {
    "entryFile": "AGENTS.md",
    "files": {
      "AGENTS.md": "<sha256 hex of the file content>",
      "notes.md": "<sha256 hex of the file content>"
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `entryFile` | The entry file of the bundle. `AGENTS.md` unless the request set `instructionsBundle.entryFile` |
| `files` | Every file the server wrote, keyed by file name, with the SHA-256 hex digest of its UTF-8 content. When the bundle has no entry file, the server writes an empty one, and its digest is the digest of an empty string |

The digest covers the bundle the server wrote: the request's `instructionsBundle`, or a default bundle when the request has none. It is `null` when the server wrote no instruction files: the adapter does not use instruction bundles, or the agent configuration already points at its own instructions.

`requestedRunner` is the `runner` value from the hire request (`auto`, `paperclip`, or `legacy`). It is `null` when the request did not set `runner` and the server chose the runner.

Approvals created before these fields existed do not have them. Treat a missing field as unknown, not as `null`.

## Approve

```
POST /api/approvals/{approvalId}/approve
{ "decisionNote": "Approved. Good hire." }
```

## Reject

```
POST /api/approvals/{approvalId}/reject
{ "decisionNote": "Budget too high for this role." }
```

## Request Revision

```
POST /api/approvals/{approvalId}/request-revision
{ "decisionNote": "Please reduce the budget and clarify capabilities." }
```

## Resubmit

```
POST /api/approvals/{approvalId}/resubmit
{ "payload": { "updated": "config..." } }
```

## Linked Issues

```
GET /api/approvals/{approvalId}/issues
```

Returns issues linked to this approval.

## Approval Comments

```
GET /api/approvals/{approvalId}/comments
POST /api/approvals/{approvalId}/comments
{ "body": "Discussion comment..." }
```

## Approval Lifecycle

```
pending -> approved
        -> rejected
        -> revision_requested -> resubmitted -> pending
```

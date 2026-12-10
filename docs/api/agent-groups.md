---
title: Agent Groups
summary: Group agents and assign a connection to the whole group
---

An agent group is a named set of agents in one company. When you assign a connection to a group, every agent of the group gets the connection.

All routes need a board user. Agents cannot call them. Every board member of the company can read groups. A company owner or admin, or an instance admin, can change them. A member who created a connection, or who can manage connections, can assign that connection to a group and remove it.

## The Group Object

```json
{
  "id": "0d6f0f0e-6f4f-4b0f-9a55-0c2d1f2f6f10",
  "companyId": "5b9c1f6e-3a39-4a44-9b3d-7f0f6f6e1a11",
  "name": "Release",
  "description": "Agents that ship releases",
  "agentIds": ["8f3c0c62-6b1d-4c3a-9a55-1f2e3d4c5b6a"],
  "connections": [
    {
      "connectionId": "c2a7d3a4-88b1-4f0b-8f0e-2b6f0c1d9e77",
      "connectionName": "GitHub",
      "appKey": "github",
      "identity": "dedicated",
      "accountLogin": "release-bot",
      "missingAgentIds": [],
      "assignedAt": "2026-12-08T10:00:00.000Z"
    }
  ],
  "createdAt": "2026-12-08T10:00:00.000Z",
  "updatedAt": "2026-12-08T10:00:00.000Z"
}
```

`identity` says which account the group's agents use on the connection:

- `dedicated`: the connection's dedicated account, for all their work, including routines.
- `personal`: the account of the person who gives the instructions.
- `shared`: the connection's shared account.

`missingAgentIds` lists agents of the group that do not have access to the connection now. Assign the connection again to give the access back.

## List Groups

```
GET /api/companies/{companyId}/agent-groups
```

Returns the company's groups in name order.

## Create a Group

```
POST /api/companies/{companyId}/agent-groups
```

```json
{ "name": "Release", "description": "Agents that ship releases", "agentIds": ["..."] }
```

`description` and `agentIds` are optional. A group holds at most 200 agents. The response is `201` with the group. A name that the company already uses returns `409`. An agent that is terminated or belongs to another company returns `422`.

## Get, Rename, and Delete a Group

```
GET /api/agent-groups/{groupId}
PATCH /api/agent-groups/{groupId}
DELETE /api/agent-groups/{groupId}
```

`PATCH` accepts `name`, `description`, or both. `DELETE` removes the group, and its agents lose the access that the group gave them.

## Replace the Agents of a Group

```
PUT /api/agent-groups/{groupId}/members
```

```json
{ "agentIds": ["..."] }
```

An agent that joins gets the group's connections. An agent that leaves loses the access that the group gave it, unless another of its groups has the same connection.

## Assign a Connection to a Group

```
PUT /api/agent-groups/{groupId}/connections/{connectionId}
```

The request has no body and is idempotent. Only app connections can be assigned. A connection with a dedicated account returns `409` until its account is connected. An owner or admin also needs the right to manage connections and the right to change the settings of each agent of the group. Any other member needs to have created the connection or to have the right to manage connections.

## Remove a Connection from a Group

```
DELETE /api/agent-groups/{groupId}/connections/{connectionId}
```

The group's agents lose the access that the group gave them. Access that a person gave to one agent on the connection's permissions page stays.

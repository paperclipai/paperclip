---
title: Goals and Projects
summary: Goal hierarchy and project management
---

Goals define the "why" and projects define the "what" for organizing work.

## Goals

Goals form a hierarchy: company goals break down into team goals, which break down into agent-level goals.

### List Goals

```
GET /api/companies/{companyId}/goals
```

### Get Goal

```
GET /api/goals/{goalId}
```

### Create Goal

```
POST /api/companies/{companyId}/goals
{
  "title": "Launch MVP by Q1",
  "description": "Ship minimum viable product",
  "level": "company",
  "status": "active"
}
```

### Update Goal

```
PATCH /api/goals/{goalId}
{
  "status": "achieved",
  "description": "Updated description"
}
```

Valid status values: `planned`, `active`, `achieved`, `cancelled`.

## Projects

Projects group related issues toward a deliverable. They can be linked to goals and have workspaces (repository/directory configurations).

### List Projects

```
GET /api/companies/{companyId}/projects
```

### Get Project

```
GET /api/projects/{projectId}
```

Returns project details including workspaces.

### Create Project

```
POST /api/companies/{companyId}/projects
{
  "name": "Auth System",
  "description": "End-to-end authentication",
  "goalIds": ["{goalId}"],
  "status": "planned",
  "workspace": {
    "name": "auth-repo",
    "cwd": "/path/to/workspace",
    "repoUrl": "https://github.com/org/repo",
    "repoRef": "main",
    "isPrimary": true
  }
}
```

Notes:

- `environmentId` optionally selects the project's workspace storage: the storage
  that this environment uses. When omitted, storage follows the creator's effective
  default environment. If that default is unavailable and only one storage owner is
  available, the project uses that owner. The project does not save the environment,
  and it does not change where runs execute.
- `expectedStorageProviderPluginId` optionally guards the observed storage owner.
  Use `GET /api/companies/{companyId}/project-environments` to discover compatible
  groups and the creator's default. A group's `requiresGitAuthorization` is true
  only when its provider declares `projects.git-credentials`. Private sources
  require standing consent only for these providers. Unknown or changed storage is rejected.
- `workspace` is optional. If present, the project is created and seeded with that workspace.
- A workspace must include at least one of `cwd` or `repoUrl`.
- For repo-only projects, omit `cwd` and provide `repoUrl`.

### GitHub authorization for private repositories

Reuse an existing personal connection for background project provisioning:

```text
GET /api/companies/{companyId}/project-git-authorizations
GET /api/projects/{projectId}/git-authorization
PUT /api/projects/{projectId}/git-authorization
{"grantId": "{yourGrantId}"}
```

The company endpoint lists only the signed-in person's active company-installed
GitHub grants, with the repository IDs each connection covers. It never returns
credentials. A project editor can save their chosen `gitAuthorizationGrantId`
with `POST /api/companies/{companyId}/projects`, or with
`PUT /api/projects/{projectId}/repositories` alongside `repositoryIds`. Consent
and repository setup commit together. Agents cannot set this standing consent.
Use `{"grantId": null}` on the authorization endpoint to revoke it.

The project endpoint filters choices to connections that cover every private
source. Its `authorizedRepositoryIds` lists repositories covered by the saved,
active grant, limited to current project sources and repositories visible to the
viewer through their own eligible connections. Repository editors use this list
to request replacement consent when draft sources exceed saved access. The
project's `workspaceProvider.requiresGitAuthorization` reports the same provider
capability used during creation.

A task blocked on missing authorization shows a connection chooser. Accepting
it records consent and resumes preparation. An agent can request the same card
with `request_human_input`, `interactionKind: "project_git_authorization"`, and
`payload: {"projectId": "{projectId}"}`. Task-time GitHub identity remains separate
from background project consent.

### Update Project

```
PATCH /api/projects/{projectId}
{
  "status": "in_progress"
}
```

If an interrupted deletion leaves the project in `deleting`, a board actor
with `project:read` and `project:write_workspace` can send a status-only PATCH
like the one above to reopen it. Paperclip waits for project activity to stop
before accepting new runs. A live deletion claim or a drain timeout returns
`409 Conflict`. Reopening keeps the project and its files.

Workspace storage is fixed at creation. A change of
`executionWorkspacePolicy.storageProviderPluginId` returns `409`
(`project_storage_locked`). Runs use the agent's environment, not a project setting.

When `env` contains a variable that an active plugin environment sets on its
own tasks (`protectedEnvironmentKeys`), create and update still save it. The
response then includes `configurationWarnings` entries with code
`protected_environment_variable`, a `field` such as `env.KEY`, and a `message`
that names those environments. Agents that run there may see the environment's
value instead.

### Delete Project

```http
DELETE /api/projects/{projectId}
DELETE /api/projects/{projectId}?deleteFiles=true
```

The request requires company access and `project:read`. Managed-file cleanup
also requires a board actor with `project:write_workspace` permission.

By default, project deletion leaves files on disk. Pass `deleteFiles=true` or
`deleteFiles=1` to request cleanup. Omitting the parameter or using `false` or
`0` leaves files on disk. Cleanup is limited to the project's directory at
`projects/{companyId}/{projectId}` under the Paperclip instance root. Paperclip
requires Linux with `/proc/self/fd` for managed-file cleanup and refuses redirected
directories. External workspace folders
and remote repositories are outside the cleanup scope.

Deletion can return `409 Conflict` while the project still has linked tasks,
retained task workspaces, unsettled execution charges, or a deletion already
in progress. Cost and finance records are retained with their project references
cleared when deletion succeeds.

A successful deletion returns `200 OK` with the deleted project's record and
a `fileCleanup` field:

| `fileCleanup` | Meaning |
| --- | --- |
| `not_requested` | File cleanup was not requested. |
| `succeeded` | The managed directory was removed or was already absent. |
| `failed` | The project was deleted from the database, but managed-file cleanup failed. Files may remain. |

## Project Workspaces

Workspaces link a project to a repository and directory:

```
POST /api/projects/{projectId}/workspaces
{
  "name": "auth-repo",
  "cwd": "/path/to/workspace",
  "repoUrl": "https://github.com/org/repo",
  "repoRef": "main",
  "isPrimary": true
}
```

Agents use the primary workspace to determine their working directory for project-scoped tasks.

### Manage Workspaces

```
GET /api/projects/{projectId}/workspaces
PATCH /api/projects/{projectId}/workspaces/{workspaceId}
DELETE /api/projects/{projectId}/workspaces/{workspaceId}
```

---
title: Goals and Projects
summary: Goal hierarchy and project management
---

Goals define the "why" and projects define the "what" for organizing work.

## Goals

Goals form a hierarchy: company goals break down into team goals, which break down into agent-level goals.

Authorization requirements:

- Reading goals (`GET /api/companies/{companyId}/goals`, `GET /api/goals/{goalId}`) requires company access and `goal:read`. Restricted agent keys (`low_trust_review`, `skill_test`, `task_bridge`) and unauthorized callers receive `403`.
- Creating, updating, or deleting goals (`POST /api/companies/{companyId}/goals`, `PATCH /api/goals/{goalId}`, `DELETE /api/goals/{goalId}`) requires company access and `goal:manage`. Viewers, pending/inactive agents, and restricted agent keys (`low_trust_review`, `skill_test`, `task_bridge`) receive `403`.
- Project and issue read projections (`GET /api/companies/{companyId}/projects`, `GET /api/projects/{projectId}`, `GET /api/companies/{companyId}/issues`, `GET /api/issues/{issueId}`, `GET /api/issues/{issueId}/heartbeat-context`, and agent inbox endpoints) also redact `goal`, `goalId`, `goalIds`, and `goals` for non-standard trust agents.

### List Goals

```
GET /api/companies/{companyId}/goals
```

Agents with `low_trust_review` or `denied` trust resolution receive an empty list (`[]`).

### Get Goal

```
GET /api/goals/{goalId}
```

Agents with `low_trust_review` or `denied` trust resolution receive `404 Not Found`. Goal mutations (`POST`, `PATCH`, `DELETE`) return `403 Forbidden`, and linked goal metadata (`goal`, `goalId`, `goalIds`, `goals`) is redacted from project and issue read projections.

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

> **Restricted agents (`low_trust_review` / `denied`):** Agents whose request trust does not resolve to `standard` retain read access to projects within their trust boundary, but `POST /api/companies/{companyId}/projects`, `PATCH /api/projects/{projectId}`, and `DELETE /api/projects/{projectId}` return `403 Forbidden`.

### List Projects

```
GET /api/companies/{companyId}/projects
```

Private projects are visible only to explicit project access members (users, agents, or teams) and members of the project's owning team. Instance-admin status does not grant silent access to private projects (`local_implicit` single-user mode retains direct local access). The list endpoint omits unreadable private projects.

### Get Project

```
GET /api/projects/{projectId}
```

Returns project details including workspaces. Unreadable private projects return `404 Not Found` (including for non-member company owners and administrators). Agents with `low_trust_review` or `denied` trust resolution can read in-boundary projects with goal metadata redacted (`goalId: null`, `goalIds: []`, `goals: []`), and cannot create, update, or delete projects (`403 Forbidden`).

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

### Repositories and the default repository

```text
PUT /api/projects/{projectId}/repositories
{
  "repositoryIds": ["123", "456"],
  "defaultRepositoryId": "456",
  "repositoryRefs": { "456": "release/v2" }
}
```

`repositoryIds` replaces the project's GitHub repositories. The optional
`defaultRepositoryId` picks which of them becomes the project's primary
workspace: the repository that gets the task worktree by default. It must be
one of `repositoryIds`, or the request returns `400`. When you omit it, the
current primary stays. If you remove the primary, the oldest remaining
workspace becomes primary.

The optional `repositoryRefs` map sets or clears per-repository base branches
(`repoRef` / `defaultRef`) on the corresponding project workspaces. Every key
in `repositoryRefs` must appear in `repositoryIds` (`400` otherwise). Passing
an empty string clears a repository's custom base branch back to the repository
default; omitting `repositoryRefs` preserves existing branch configuration.

`POST /api/companies/{companyId}/projects` also accepts optional
`repositoryRefs`, `idempotencyKey`, and `context` payloads so repositories,
files, folders, chats, and artifacts can be attached atomically during project
creation.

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

### Project Access Members

```text
GET    /api/projects/{projectId}/access-members
POST   /api/projects/{projectId}/access-members
DELETE /api/projects/{projectId}/access-members/{memberId}
```

Manages explicit membership for private projects (`visibility: "private"`).

`POST /api/projects/{projectId}/access-members` accepts:

```json
{
  "subjectType": "user | agent | team",
  "subjectId": "{principalId}"
}
```

Authorization:
- Board callers who can manage project privacy (privacy owner, team lead, or company `owner`/`admin`) can add or remove `user`, `agent`, and `team` access members.
- Standard-trust manager agents that already belong to the private project can add a direct-report subordinate (`subjectType: "agent"`, where `target.reportsTo === caller.agentId`), provided the calling agent's responsible user(s) also have read access to the project. Non-standard trust agents, peer agents, and `user`/`team` additions by agents are rejected with `403`.
- `POST /api/agents/{agentId}/project-access` remains board-only because it expands low-trust agent containment boundaries rather than private-project membership.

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

### List Execution Workspaces

```text
GET /api/companies/{companyId}/execution-workspaces
GET /api/companies/{companyId}/execution-workspaces?projectId={projectId}&summary=true&excludeArchived=true&includeRuntimeServices=true
```

Lists readable execution workspaces in the company, ordered by `lastUsedAt` descending (`id` ascending when cursor-paginated).

Query parameters:

- `projectId` — filter to a single project UUID.
- `projectWorkspaceId` — filter to execution workspaces linked to a specific project workspace UUID.
- `issueId` — filter by `sourceIssueId`.
- `status` — comma-separated status filter (`active`, `idle`, `in_review`, `archived`, `cleanup_failed`).
- `excludeArchived` — boolean (`true` / `false`, default `false`). Excludes `archived` execution workspaces in SQL before JSONB projection.
- `summary` — boolean (`true` / `false`, default `false`). Returns lightweight `ExecutionWorkspaceSummary` objects (`id`, `name`, `mode`, `status`, `cwd`, `branchName`, `projectWorkspaceId`, `lastUsedAt`) instead of full `ExecutionWorkspace` records and omits `metadata`.
- `includeRuntimeServices` — boolean (`true` / `false`, default `false`; applies when `summary=true`). Enriches each summary row with `baseRef` (`string | null`), `updatedAt` (`string`), `hasRuntimeConfig` (`boolean`), and effective `runtimeServices` (`WorkspaceRuntimeService[]`) while continuing to omit `metadata`.
- `reuseEligible` — boolean (`true` / `false`, default `false`). Filters to open, non-archived isolated/branch/sandbox workspaces eligible for reuse.
- `selectableForTask` — boolean (`true` / `false`, default `false`). Filters to workspaces selectable for a new task.
- `ids` — comma-separated list of up to `100` canonical workspace UUIDs (requires `summary=true`).
- `limit` and `cursor` — optional cursor pagination (`limit` `1`–`200`, `cursor` workspace UUID; requires `summary=true`).

## Project Context

Projects can attach shared reference context alongside repositories: uploaded
files and folders, linked chats/tasks, and linked task artifacts (documents,
attachments, and work products).

Authorization requirements:

- Reading project context (`GET /api/projects/{projectId}/context`) requires
  company access and read access to the project. Linked chat and artifact items
  are filtered per item using the caller's current issue read permissions, so
  restricted callers never observe items from unreadable issues.
- Uploading draft files (`POST /api/companies/{companyId}/project-context/uploads`)
  and mutating project context (`POST /api/projects/{projectId}/context/files`,
  `POST /api/projects/{projectId}/context/links`,
  `DELETE /api/projects/{projectId}/context/{itemId}`,
  `DELETE /api/projects/{projectId}/context/folders?folder={folderName}`) require
  company access, project read access, and standard project mutation permission
  (non-standard trust agents receive `403`).
- Draft uploaded assets are scoped to the uploader and can only be bound to a
  single project once; attempts to attach another actor's draft or an already
  bound asset return `403`.

### Upload Draft Context File (Before Project Creation)

```text
POST /api/companies/{companyId}/project-context/uploads
Content-Type: multipart/form-data
```

Accepts a single `file` field (max 50 MB; dangerous executable/script extensions
and MIME types are rejected) and an optional `relativePath` form field for
folder uploads. Returns asset metadata (`assetId`, `originalFilename`,
`contentType`, `byteSize`, `sha256`, `contentPath`) that can be passed in
`context.fileUploads` on `POST /api/companies/{companyId}/projects` or
`POST /api/projects/{projectId}/context/links`.

### List Project Context

```text
GET /api/projects/{projectId}/context
GET /api/projects/{projectId}/context?view=paged&limit=50&offset=0
```

- Without `view=paged`, returns up to `200` visible `ProjectContextItem`
  entries as a JSON array.
- With `view=paged`, accepts `limit` (`1`–`200`, default `50`) and `offset`
  (`>= 0`, default `0`) and returns `{ items, hasMore, nextOffset }`.
  Unreadable issue-linked rows are filtered before pagination so `hasMore` and
  `nextOffset` reflect only items the caller is authorized to read.

### Upload File to Project Context

```text
POST /api/projects/{projectId}/context/files
Content-Type: multipart/form-data
```

Uploads a single `file` (max 50 MB) with an optional `relativePath` field
directly into the project's context and returns the created
`ProjectContextItem` (`201 Created`).

### Attach Context Links (Batch)

```text
POST /api/projects/{projectId}/context/links
{
  "fileUploads": [{ "assetId": "{assetId}", "relativePath": "docs/spec.md", "title": "spec.md" }],
  "chatIssueIds": ["{issueId}"],
  "artifacts": [{ "source": "document", "sourceId": "{documentId}", "issueId": "{issueId}" }]
}
```

Batch limits per request:

- `fileUploads`: up to `200` items
- `chatIssueIds`: up to `100` items
- `artifacts`: up to `100` items (`source` is `"document"`, `"attachment"`, or `"work_product"`)

Notes:

- Every linked chat/task and artifact must exist in the company and be readable
  by the caller (`422` otherwise).
- Projectless board tasks in `chatIssueIds` that the caller has `issue:mutate`
  permission to update are assigned to the project in a set-based transaction
  (inheriting project goals, private-project visibility cascade, and workspace
  policy while preserving pending workspace recovery holds and enforcing
  `agent_jwt` run liveness). Tasks already assigned to another project are
  linked as context without moving them.
- When `artifacts[].href` is omitted, the server stores a canonical issue anchor
  link (`/issues/{identifier}#document-{key}`, `#attachment-{id}`, or
  `#work-product-{id}`) so API-created artifact links remain navigable in the UI.

### Remove Project Context Item or Folder

```text
DELETE /api/projects/{projectId}/context/{itemId}
DELETE /api/projects/{projectId}/context/folders?folder={folderName}
```

- `DELETE .../context/{itemId}` removes a single file, chat, or artifact
  context entry (`404` if not found in the project).
- `DELETE .../context/folders?folder={folderName}` deletes every uploaded file
  item in the project whose `relativePath` starts with `{folderName}/` and
  returns `{ folder, removed: true, deletedCount }`.

### Picker Listing for Company Artifacts

```text
GET /api/companies/{companyId}/artifacts?view=picker&q={search}&limit=50&cursor={cursor}
```

Returns a lightweight, preview-free page (`{ items, nextCursor }`) of readable
company artifacts (documents, attachments, and work products) optimized for the
project context artifact picker without reading object-storage attachment bytes.

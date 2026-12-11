---
title: AI Connections
summary: Verify and save an existing ambient local Claude Code subscription login on Windows
---

AI connections bind LLM providers and credentials to a company and its agents. On Windows hosts where a user has already signed in with the Claude Code CLI, Paperclip can verify and save that ambient local login without running a separate isolated OAuth session.

## Use Existing Local Claude Login

```
POST /api/companies/{companyId}/ai-connections/local/existing
```

Verifies the host machine's existing Claude Code CLI subscription login using the `claude_local` environment probe and saves a personal AI connection marked with `ambientLocalLogin: true`. No OAuth token or API key is stored in the database; subsequent `claude_local` runs leave `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` unblanked so the CLI uses the host's native sign-in.

### Access and Platform Requirements

- **Authentication & host-operator authorization:** Requires a local host board operator (`local_implicit` actor in `local_trusted` deployment mode), company access to `{companyId}`, active company membership, and `connections:configure` permission. Authenticated multi-user deployments (`deploymentMode: "authenticated"`), session users, and agents are rejected with `403`.
- **Deployment availability:** Requires server-host local login to be enabled (rejected on public deployments that do not configure a trusted local stdio runtime host).
- **Platform and intent limits:** Supported only on **Windows** (`win32`) for `provider: "anthropic"`, `method: "subscription"`, and `ownership: "personal"`.
- **Host CLI prerequisite:** A working local Claude Code CLI login must already exist on the server host (`claude_hello_probe_passed`).

### Request Body

Send JSON with `Content-Type: application/json`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | `"anthropic"` | Yes | Must be `"anthropic"` for ambient local login. |
| `method` | `"subscription"` | Yes | Must be `"subscription"`. |
| `name` | `string` | Yes | Display name for the connection (1?160 characters). |
| `ownership` | `"personal"` | Yes | Must be `"personal"`. Shared connections are not supported for ambient host logins. |
| `connectionId` | `string` (UUID) | No | Existing connection ID to reconnect with the ambient local login. |
| `agentIds` | `string[]` (UUIDs) | No | Specific agent IDs granted access (up to 1000, defaults to `[]`). |
| `allAgents` | `boolean` | No | Whether all agents in the company can use this connection (defaults to `false`). |
| `localSessionId` | `string` (UUID) | No | Optional session ID accepted by the shared local intent schema; ignored by this endpoint. |

```json
{
  "provider": "anthropic",
  "method": "subscription",
  "name": "Claude Code (Windows)",
  "ownership": "personal",
  "agentIds": ["3fa85f64-5717-4562-b3fc-2c963f66afa6"],
  "allAgents": false
}
```

### Response

Returns `201 Created` with `Cache-Control: no-store` and the saved connection and grant identifiers:

```json
{
  "connectionId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "grantId": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
}
```

### Error Codes

| Code | Meaning |
|------|---------|
| `400` | Malformed JSON or request body failed validation (for example, unknown fields or invalid UUIDs). |
| `401` | Unauthenticated request. |
| `403` | Caller is not a `local_implicit` host board operator in `local_trusted` mode, or lacks access to `{companyId}`, active company membership, or `connections:configure` permission. |
| `404` | `connectionId` does not match an existing connection in `{companyId}`. |
| `422` | Server-host local login is disabled on a public deployment, the server host is not Windows, the request is not a personal Anthropic subscription, or no working local Claude Code login was detected on the machine. |

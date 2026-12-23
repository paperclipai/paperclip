---
title: OpenHands
summary: Run the OpenHands agent through an OpenHands Agent Server
---

The `openhands_agent_server` adapter runs the [OpenHands](https://github.com/OpenHands/software-agent-sdk) agent. Paperclip talks to an OpenHands Agent Server over its REST API. Each Paperclip agent session maps to one durable OpenHands conversation. Each heartbeat sends one message to that conversation and waits for the run to finish.

## When to Use

- You want the open source OpenHands agent with any LiteLLM model, including local models.
- The Agent Server runs on the Paperclip host, in a container, or on a private host.
- You want per-run token and cost reports and resumable conversations.

## When Not to Use

- No OpenHands Agent Server is reachable from the Paperclip host.
- The Agent Server cannot read the Paperclip workspace and you cannot give it a `workingDir`.

## Start an Agent Server

```sh
uvx --from openhands-agent-server agent-server --host 127.0.0.1 --port 8000
```

Or use the container image. The workspace must be mounted at the same path, or set `workingDir`:

```sh
docker run -p 127.0.0.1:8000:8000 -e SESSION_API_KEY=change-me \
  -v /path/to/workspaces:/path/to/workspaces \
  ghcr.io/openhands/agent-server:latest-python
```

Then allow the address on the Paperclip server, and restart Paperclip:

```sh
PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://127.0.0.1:8000
```

## Configuration

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `serverUrl` | string | Yes | Agent Server URL, for example `http://127.0.0.1:8000` |
| `model` | string | One of `model` or `agentProfileId` | LiteLLM model id, for example `anthropic/claude-sonnet-4-5` |
| `agentProfileId` | string | One of `model` or `agentProfileId` | Agent Server profile id. The server keeps the LLM settings and keys. |
| `workingDir` | string | No | Working directory on the Agent Server host. Defaults to the Paperclip workspace directory. |
| `paperclipApiUrl` | string | No | Paperclip API URL that the Agent Server host can reach |
| `maxIterations` | number | No | Agent step limit for each run. Default `500`. |
| `maxBudgetUsd` | number | No | Hard USD cost ceiling for the conversation |
| `timeoutSec` | number | No | Run timeout. Default `3600`. `0` disables it. |
| `env.OPENHANDS_SESSION_API_KEY` | secret | No | The server's `SESSION_API_KEY` |
| `env.LLM_API_KEY` | secret | No | LLM provider key |
| `env.LLM_BASE_URL` | string | No | Custom LLM base URL |
| `env.*` | secret | No | Other values. Most become terminal environment variables. See [Secrets](#secrets). |

## How It Works

1. On the first heartbeat, Paperclip creates a conversation with `POST /api/conversations`. Later heartbeats reuse it while the server URL and working directory stay the same.
2. Paperclip sends the selected Paperclip skills with the new conversation. The agent sees each skill's name and description, and it loads a skill when it needs it. When a skill has more files than `SKILL.md`, such as `scripts/` or `references/`, Paperclip copies the skill folder to `/tmp/paperclip-skills/<skill>-<content hash>/` on the Agent Server when it starts a new conversation. Each version of a skill has its own folder, so runs do not overwrite the files of other runs, and a resumed conversation keeps the files of the version it started with. Hidden files and `node_modules` are not copied. The limit is 200 files and 20 MB for all selected skills. A resumed conversation keeps the skills it started with.
3. Paperclip sends the wake prompt with `POST /api/conversations/{id}/events` and `run: true`.
4. Paperclip reads new events with bounded pages from `GET /api/conversations/{id}/events/search`, and it reads the run state from `GET /api/conversations/{id}`.
5. When the run finishes, Paperclip reports the tokens and cost that this run added to the conversation's LLM metrics.
6. On cancel, timeout, or a failed request after the prompt is sent, Paperclip interrupts the conversation and waits up to 15 seconds for the server to confirm. The conversation stays paused and can continue on the next heartbeat.

## Secrets

The Paperclip run token (`PAPERCLIP_API_KEY`) and `env.*` values go to the conversation as OpenHands secrets. OpenHands sets a secret in the terminal when a command refers to it by name, and it masks secret values in tool output.

Some values are not secrets, and OpenHands would mask them everywhere in the output. These values go in the prompt instead, and the agent exports them when it needs them:

- Paperclip run values, such as `PAPERCLIP_TASK_ID` and `PAPERCLIP_API_URL`.
- `env.*` values that are only `true`, `false`, `yes`, `no`, `on`, `off`, or a number, when the name does not look like a credential (`*_KEY`, `*_TOKEN`, `*_PASSWORD`, `*_PAT`, and similar).
- `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `HOME`, `LANG`, `LC_ALL`, `NODE_ENV`, `PATH`, `SHELL`, `TERM`, `TMPDIR`, and `TZ`.

A value that looks like a credential is always a secret. This includes `Authorization` headers, URLs with a password, private keys, and common token formats.

Use a loopback address, a private network, or HTTPS for `serverUrl`, and set `SESSION_API_KEY` on any server that is not on loopback.

Paperclip sends Agent Server requests through its guarded HTTP transport. The transport refuses link-local addresses, such as cloud metadata endpoints, and it pins DNS results. Loopback and private addresses are refused unless the Paperclip operator adds the origin to `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST`, the same setting as the HTTP adapter. For a local Agent Server, set `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://127.0.0.1:8000` on the Paperclip server. The `serverUrl` of an agent does not change this list.

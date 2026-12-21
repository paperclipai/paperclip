---
title: OpenHands
summary: Run the OpenHands agent through an OpenHands Agent Server
---

The `openhands_agent_server` adapter runs the [OpenHands](https://github.com/OpenHands/software-agent-sdk) agent. Paperclip talks to an OpenHands Agent Server with the SDK's TypeScript client, `@openhands/typescript-client`. Each Paperclip agent session maps to one durable OpenHands conversation. Each heartbeat sends one message to that conversation and waits for the run to finish.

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
| `env.*` | secret | No | Other values. The agent can use them as environment variables in its terminal. |

## How It Works

1. On the first heartbeat, Paperclip creates a conversation with `POST /api/conversations`. Later heartbeats reuse it while the server URL and working directory stay the same.
2. Paperclip sends the wake prompt with `POST /api/conversations/{id}/events` and `run: true`.
3. Paperclip reads new events with bounded pages from `GET /api/conversations/{id}/events/search`, and it reads the run state from `GET /api/conversations/{id}`.
4. When the run finishes, Paperclip reports the tokens and cost that this run added to the conversation's LLM metrics.
5. On cancel or timeout, Paperclip interrupts the conversation. The conversation stays paused and can continue on the next heartbeat.

## Secrets

The Paperclip run token (`PAPERCLIP_API_KEY`), other Paperclip credentials, and every `env.*` value go to the conversation as OpenHands secrets. OpenHands sets a secret in the terminal when a command refers to it by name, and it masks secret values in tool output. Non-secret Paperclip values, such as `PAPERCLIP_TASK_ID`, are listed in the prompt.

Use a loopback address, a private network, or HTTPS for `serverUrl`, and set `SESSION_API_KEY` on any server that is not on loopback.

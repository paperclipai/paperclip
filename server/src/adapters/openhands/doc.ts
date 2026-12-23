export const type = "openhands_agent_server";
export const label = "OpenHands";

export const agentConfigurationDoc = `# openhands_agent_server agent configuration

Adapter: openhands_agent_server

Use when:
- You want Paperclip to run the OpenHands agent through the OpenHands Software Agent SDK.
- An OpenHands Agent Server runs on the Paperclip host, in a container, or on a private remote host.
- You want one durable OpenHands conversation per Paperclip agent session, resumed across heartbeats.

Don't use when:
- No OpenHands Agent Server is reachable from the Paperclip host.
- The Agent Server cannot see the Paperclip workspace path and you cannot give it a workingDir of its own.

Start an Agent Server:
- uvx --from openhands-agent-server agent-server --host 127.0.0.1 --port 8000
- docker run -p 127.0.0.1:8000:8000 -e SESSION_API_KEY=... ghcr.io/openhands/agent-server:latest-python

Core fields:
- serverUrl (string, required): Agent Server base URL, for example http://127.0.0.1:8000.
- env.OPENHANDS_SESSION_API_KEY (string, optional): the server's SESSION_API_KEY. Sent as X-Session-API-Key.
- model (string, optional): LiteLLM model id, for example anthropic/claude-sonnet-4-5 or openai/gpt-5.
- env.LLM_API_KEY (string, optional): LLM provider key, sent to the Agent Server with the conversation.
- env.LLM_BASE_URL (string, optional): custom LLM base URL.
- agentProfileId (string, optional): Agent Server profile id. Use it instead of model and LLM_API_KEY to keep LLM keys on the server.
- workingDir (string, optional): working directory on the Agent Server host. Defaults to the Paperclip workspace cwd.
- paperclipApiUrl (string, optional): Paperclip API URL reachable from the Agent Server host.
- maxIterations (number, optional): agent step limit for each run. Defaults to 500.
- maxBudgetUsd (number, optional): hard USD cost ceiling for the conversation.
- timeoutSec (number, optional): run timeout. Defaults to 3600. 0 disables it.
- instructionsFilePath (string, optional): agent instructions file prepended to the prompt.
- promptTemplate (string, optional): heartbeat prompt template.
- bootstrapPromptTemplate (string, optional): first-run-only bootstrap prompt template.
- env.* (optional): other values are sent as conversation secrets. The agent can use them as environment variables in its terminal, and OpenHands masks their values in tool output. Values that are only a boolean or a number (unless the name looks like a credential), and GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>, HOME, LANG, LC_ALL, NODE_ENV, PATH, SHELL, TERM, TMPDIR and TZ, go in the prompt instead.

Runtime mapping:
- Creates a conversation with POST /api/conversations, or resumes the stored one.
- Sends the wake prompt with POST /api/conversations/{id}/events and run=true.
- Reads new events with GET /api/conversations/{id}/events/search and the run state with GET /api/conversations/{id}.
- Pauses the conversation on cancel or timeout with POST /api/conversations/{id}/pause.
- Reports the tokens and cost that this run added to the conversation's LLM metrics.

Security guidance:
- Prefer a loopback, private network, or HTTPS Agent Server URL.
- Set SESSION_API_KEY on every Agent Server that is not on loopback.
- The Paperclip run token goes to the Agent Server as the PAPERCLIP_API_KEY conversation secret.
`;

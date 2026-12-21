export const type = "vibe_local";
export const label = "Vibe";

export const models: Array<{ id: string; label: string }> = [];

export const agentConfigurationDoc = `# vibe_local agent configuration

Adapter: vibe_local (Vibe)

Use when:
- You want Paperclip to run a Vibe CLI agent locally on the host machine
- You want each agent to keep its own isolated Vibe state (VIBE_HOME), so
  concurrent agents do not share Vibe config files, sessions, or file-based
  credentials by default
- You want session resume across runs via the Vibe session id
- Your models are configured as generic Vibe config.toml aliases

Don't use when:
- You need a one-shot shell command (use the process adapter instead)
- You need webhook-style external invocation (use a gateway adapter instead)
- The vibe CLI is not installed on the host

Core fields:
- cwd (string, optional): absolute working directory for the agent process
- model (string, optional): generic Vibe model alias from the agent's own
  config.toml [[models]] entries, passed as --model <alias>. No provider or
  model is hardcoded by this adapter; leave empty to use the Vibe default.
- thinking (string, optional): off | low | medium | high | xhigh | max,
  passed as --thinking <level>
- approvalPolicy (string, optional): ask | accept-edits | smart-approve |
  auto-approve, passed as --approval-policy. Defaults to accept-edits;
  auto-approve is never the default.
- command (string, optional): vibe CLI command. Resolution:
  command -> PAPERCLIP_VIBE_CLI_PATH -> vibe on PATH.
- env (object, optional): KEY=VALUE environment variables for the agent
  process. Provider credentials belong here or in the agent's own
  VIBE_HOME/.env; this adapter requires no specific provider key.
- instructionsFilePath (string, optional): path to a markdown instructions
  file (relative to cwd or absolute) prepended to the run prompt with a
  relative-path directive; unreadable files warn and are skipped.
- promptTemplate (string, optional): run prompt template

Skills:
- Paperclip skills assigned to the agent are symlinked into the agent's own
  VIBE_HOME/skills directory (never a shared ~/.vibe and never the cwd), and
  re-asserted before each run; user entries there are left untouched.

Isolation:
- Every agent runs with its own VIBE_HOME (default:
  <paperclip instance root>/companies/<companyId>/vibe/agents/<agentId>/home,
  mode 0700), overridable per agent with vibeHome (string, optional).
  VIBE_HOME is always set by the adapter and wins over any env value.
- Vibe config files, sessions, and file-based credentials ($VIBE_HOME/.env)
  are per-agent. Authentication can also come from environment bindings: the
  agent process inherits the sanitized host environment plus config env, so
  host-provided credentials are visible to the process and are NOT isolated
  by VIBE_HOME.

Sessions:
- The Vibe session id is stored in sessionParams together with the cwd and
  VIBE_HOME it belongs to. A stored session is only resumed when both match
  the current run; otherwise a fresh session starts. Vibe accepts model and
  thinking flags only for new sessions, so the adapter omits them on resume.
  If a resume fails with an unknown-session error, the adapter retries once
  with a fresh session and stores the replacement session when it succeeds.

Operational fields:
- timeoutSec (number, optional): run timeout in seconds (0 = no timeout)
- graceSec (number, optional): SIGTERM grace period in seconds
`;

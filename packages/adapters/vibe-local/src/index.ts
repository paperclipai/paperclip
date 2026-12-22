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
- The vibe CLI is not installed on the host (3.2.7 or newer is required)
- You need to run the agent on a remote SSH or sandbox target; this adapter is local-only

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
- extraArgs (array of strings, optional): additional CLI arguments. Arguments
  owned by the adapter, including model, thinking, approval, workspace, session,
  prompt and output flags, are rejected so they cannot bypass run accounting.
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
  Task-level adapter overrides cannot set vibeHome; only an operator can set it
  on the agent. VIBE_HOME is always set by the adapter and wins over any env value.
- Vibe config files, sessions, and file-based credentials ($VIBE_HOME/.env)
  are per-agent. AGENTS_HOME is also set to a private agents-home directory
  inside VIBE_HOME, so shared ~/.agents skills are not discovered. Each run
  requests a dedicated app-server and clears inherited app-server/replay
  overrides. Organization-enforced sharing can override this flag and must be
  disabled by the operator for isolation. The host OS
  keyring is disabled with VIBE_TEST_DISABLE_KEYRING=1; authentication must
  come from per-agent files or environment bindings. The agent process inherits
  the sanitized host environment plus config env, so host-provided environment
  credentials are visible to the process and are NOT isolated by VIBE_HOME.
- Vibe subagents are disabled with VIBE_ENABLE_SUBAGENTS=false. Paperclip agents
  provide orchestration instead. If an export nevertheless contains subagents,
  their lifetime usage cannot be delta-accounted safely and the run is marked
  accounting-incomplete rather than silently undercounted.

Sessions:
- The Vibe session id is stored in sessionParams together with the cwd,
  VIBE_HOME, model and thinking level it belongs to. A stored session is only
  resumed when all of these match the current run; otherwise a fresh session
  starts. Vibe accepts model and thinking flags only for new sessions, so the
  adapter omits them on an unchanged resume. An unknown-session failure clears
  the rejected session and returns that attempt's own result. The adapter never
  starts a second process for an automatic retry; the next manual run starts fresh.

Accounting:
- Root usage and cost are read from Vibe's final export.json and reported as
  per-run usage through ctx.onUsage and the final adapter result. Vibe includes
  cached reads in input_tokens, so the adapter subtracts that subset to match
  Paperclip's inputTokens contract. This adapter emits final accounting only
  and does not claim live budget-checkpoint parity.
- usageComplete is true only for schema version 1, a recognized outcome and
  export exit code consistent with the process exit, valid root usage and cost
  fields, and no subagents. Missing or malformed exports, missing usage,
  invalid subagent data, and subagent usage are explicitly incomplete and
  unpriced. Structured export errors and Vibe
  outcomes such as turn_limit, token_limit, price_limit, deadline, terminated,
  length, refusal and aborted are preserved in the result.

Operational fields:
- timeoutSec (number, optional): run timeout in seconds (0 = no timeout)
- graceSec (number, optional): SIGTERM grace period in seconds
`;

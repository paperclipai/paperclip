export const type = "atomcode_local";
export const label = "AtomCode (local)";

export const SANDBOX_INSTALL_COMMAND =
  "curl -fsSL https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/scripts/install.sh | sh";

export const models: Array<{ id: string; label: string }> = [];

export const agentConfigurationDoc = `# atomcode_local agent configuration

Adapter: atomcode_local

Use when:
- You want Paperclip to run AtomCode (the MIT terminal coding agent) locally as the agent runtime
- You want AtomCode's own read/edit/run/verify loop with its provider config from ~/.atomcode/config.toml
- You want sessions continued across heartbeats with --resume

Don't use when:
- You need webhook-style external invocation (use openclaw_gateway or http)
- You only need one-shot shell commands (use process)
- AtomCode is not installed on the machine that runs Paperclip

Core fields:
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- promptTemplate (string, optional): user prompt template. Defaults to Paperclip's agent template.
- model (string, optional): AtomCode model id, passed as --model. Omit to use the provider default from config.toml.
- provider (string, optional): AtomCode provider name, passed as --provider. Omit to use config.toml's default_provider.
- command (string, optional): defaults to "atomcode"
- extraArgs (string[], optional): additional CLI args
- env (object, optional): KEY=VALUE environment variables

Operational fields:
- timeoutSec (number, optional): run timeout in seconds (0 disables)
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- Headless runs use \`atomcode -p <prompt> --output-format jsonl\`; the prompt is an argument, not stdin.
  AtomCode rejects a positional prompt and has no --prefill flag, so \`-p\` is the only headless lane.
- Auth and provider selection come from ~/.atomcode/config.toml (\`atomcode login\`, /provider) or
  ATOMCODE_API_KEY / ATOMCODE_BASE_URL / ATOMCODE_MODEL. Paperclip does not copy credentials.
- The run's session id is read from the \`run.started\` event and resumed with \`--resume <id>\`.
  AtomCode has no create-with-id flag, so a first run's id is only known after it starts.
- ACP is available (\`atomcode acp\`) but is not wired to this adapter yet; the CLI lane is used.
`;

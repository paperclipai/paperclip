import { buildSandboxNpmInstallCommand } from "@paperclipai/adapter-utils";

export const type = "copilot_local";
export const label = "GitHub Copilot CLI (local)";

export const SANDBOX_INSTALL_COMMAND = buildSandboxNpmInstallCommand("@github/copilot");

export const DEFAULT_COPILOT_LOCAL_MODEL = "auto";

export const models = [
  { id: DEFAULT_COPILOT_LOCAL_MODEL, label: "Auto" },
  { id: "claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5.5", label: "Claude Haiku 5.5" },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "gpt-5.3-codex", label: "GPT-5.3-Codex" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon" },
];

export const COPILOT_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CopilotReasoningEffort = (typeof COPILOT_REASONING_EFFORTS)[number];

export function resolveCopilotReasoningEffort(effort: string): CopilotReasoningEffort | null {
  const normalized = effort.trim().toLowerCase();
  return (COPILOT_REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as CopilotReasoningEffort)
    : null;
}

export const agentConfigurationDoc = `# copilot_local agent configuration

Adapter: copilot_local

Use when:
- You want Paperclip to run the GitHub Copilot CLI (copilot) locally on the host machine, using the Copilot account already signed in there
- You want Copilot sessions resumed across heartbeats with --resume
- You want to pick from the models your Copilot plan offers (Claude, GPT, Gemini, Grok, ...) or let Copilot choose with "auto"

Don't use when:
- You need webhook-style external invocation (use http or openclaw_gateway)
- You only need a one-shot script without an AI coding agent loop (use process)
- The GitHub Copilot CLI is not installed, or not signed in, on the machine that runs Paperclip
- You want Copilot to run on a Paperclip Runner with a token-based login (use the GitHub Copilot runtime in Paperclip Runner)

Core fields:
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- instructionsFilePath (string, optional): absolute path to a markdown instructions file prepended to the run prompt. Sibling files in the same directory (HEARTBEAT.md, SOUL.md, TOOLS.md) are made readable via --add-dir for local runs.
- promptTemplate (string, optional): run prompt template
- model (string, optional): Copilot model id (for example claude-sonnet-5.5 or gpt-6.2-sol) or "auto". Defaults to auto. The picker lists the models your Copilot account can use, read live from the CLI.
- effort (string, optional): reasoning effort (none | minimal | low | medium | high | xhigh | max), forwarded as --reasoning-effort. Models ignore levels they do not support.
- command (string, optional): defaults to "copilot"
- extraArgs (string[], optional): additional CLI args, for example --deny-tool 'shell(rm)'. Flags the adapter owns (-p/--prompt, -i/--interactive, --output-format, -r/--resume, --continue, --session-id, --connect, --usage-output-file, --acp) are ignored.
- dangerouslySkipPermissions (boolean, optional): defaults to true, which adds --allow-all so Copilot can use any tool, path and URL without asking. Set it to false to leave --allow-all out; the run then refuses every tool call that extraArgs do not pre-approve with --allow-tool, --allow-url or --add-dir, so it is effectively read-only.
- env (object, optional): KEY=VALUE environment variables

Operational fields:
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- Runs use \`copilot --output-format json --stream off --allow-all --no-ask-user\` with the prompt on stdin. --allow-all lets Copilot use any tool, path and URL without asking, which an unattended run needs; --deny-tool rules in extraArgs still win over it. Set dangerouslySkipPermissions to false to drop --allow-all.
- The adapter sets a headless-safe environment (NO_COLOR=1, COPILOT_AUTO_UPDATE=false) so a run never waits on a prompt or downloads a CLI update.
- Authentication uses the Copilot login on the host (\`copilot login\`). COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN set in env take precedence. For remote environments, set one of those tokens in env.
- Bring your own key: with COPILOT_PROVIDER_BASE_URL (and COPILOT_PROVIDER_TYPE, COPILOT_PROVIDER_API_KEY) set in env, Copilot talks to that model provider and needs no GitHub login. Those runs are recorded as API usage billed by the provider instead of subscription usage.
- Sessions resume with \`--resume <session_id>\` when the stored session cwd matches the current cwd; if Copilot no longer knows the session, the run is retried once in a fresh session.
- A model the account cannot use fails the run with error code model_not_found; pick another model from the picker (or "auto").
- Token usage and AI credits come from Copilot's --usage-output-file. Runs are billed as subscription usage by default; Copilot does not report a dollar cost.
- Desired Paperclip skills are delivered through COPILOT_SKILLS_DIRS pointing at a per-run directory, so the user's ~/.copilot skills are left untouched. Remote runs upload the same directory to the remote environment and point COPILOT_SKILLS_DIRS at it.
- Test environment sends one real "Respond with hello." request, so it uses a little of the account's Copilot quota.
`;

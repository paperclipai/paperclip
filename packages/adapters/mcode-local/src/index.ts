import { buildSandboxNpmInstallCommand } from "@paperclipai/adapter-utils";

export const type = "mcode_local";
export const label = "MiniMax Code (local)";

export const SANDBOX_INSTALL_COMMAND = buildSandboxNpmInstallCommand("@minimax-ai/code");

export const DEFAULT_MCODE_LOCAL_MODEL = "m:minimax:MiniMax-M3.1-Flash:v:thinking";

export const models = [
  { id: DEFAULT_MCODE_LOCAL_MODEL, label: "M3.1 Flash · thinking" },
  { id: "m:minimax:MiniMax-M3.1-Flash:v:", label: "M3.1 Flash" },
  { id: "m:minimax:MiniMax-M3:v:thinking", label: "M3 · thinking" },
  { id: "m:minimax:MiniMax-M3:v:", label: "M3" },
];

export const agentConfigurationDoc = `# mcode_local agent configuration

Adapter: mcode_local

Use when:
- You want Paperclip to run MiniMax Code (mcode) locally on the host machine
- You want MiniMax models through MiniMax's own coding agent, driven over ACP

Don't use when:
- You need webhook-style external invocation (use http or openclaw_gateway)
- You only need a one-shot script without an AI coding agent loop (use process)
- MiniMax Code is not installed on the machine that runs Paperclip

Core fields:
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- instructionsFilePath (string, optional): absolute path to a markdown instructions file prepended to the run prompt
- promptTemplate (string, optional): run prompt template
- model (string, optional): the ACP model option value that mcode advertises, for example m:minimax:MiniMax-M3:v:thinking. Defaults to the model configured in mcode.
- command (string, optional): defaults to "mcode"
- extraArgs (string[], optional): additional arguments appended to "mcode acp"
- env (object, optional): KEY=VALUE environment variables

Operational fields:
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- The adapter is ACP-only: it launches \`mcode acp\` through the shared ACP engine.
- Authentication uses \`mcode login --region cn|global\` on the host, or an mcode data directory selected with the MINIMAX_DATA_DIR environment variable.
- Selected Paperclip skills are tracked but not delivered to the agent.
`;

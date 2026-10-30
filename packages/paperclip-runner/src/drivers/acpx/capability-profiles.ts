import { QUALIFIED_ACPX_PROFILES, type QualifiedAcpxAgent } from "./qualified-profiles.js";

/** Antigravity's interactive claims follow its declaration: 1.5.2 questions
 * arrive as `interaction_*` permission callbacks that the admission guard turns
 * into forms, and every other permission goes through the interactive runner
 * policy. They take effect with the qualification flip and not before. */
const ANTIGRAVITY_RELEASED = QUALIFIED_ACPX_PROFILES.antigravity.qualificationStatus !== "pending";

export interface AcpxCapabilityProfile {
  readonly displayName: string;
  readonly qualification: "qualified" | "pending";
  readonly models: "explicit-provider-verified" | "unverified";
  readonly permissions: "runner-policy" | "interactive" | "unverified";
  readonly questions: "form" | "cursor-extension" | "semantic-only" | "not-exposed";
  readonly plans: "native" | "cursor-decision" | "semantic-only";
  readonly tools: "authenticated-mcp" | "owned-extension" | "unverified";
  readonly recovery: "session-load" | "session-resume" | "unverified";
  readonly toolRefreshOnResume?: boolean;
  readonly usage: "reported" | "unverified";
  readonly steering: "unsupported" | "owned-extension-pending";
  readonly followUp: "controller-queue" | "owned-extension-pending";
  readonly artifacts: "policy_disabled" | "references-pending";
  readonly extensionRequests: readonly string[];
  readonly extensionNotifications: readonly string[];
}

/** These are runner integration claims, not a proxy for everything a harness can do. */
export const ACPX_CAPABILITY_PROFILES: Readonly<Record<QualifiedAcpxAgent, AcpxCapabilityProfile>> = {
  antigravity: {
    displayName: "Google Antigravity", qualification: ANTIGRAVITY_RELEASED ? "qualified" : "pending",
    models: ANTIGRAVITY_RELEASED ? "explicit-provider-verified" : "unverified",
    permissions: ANTIGRAVITY_RELEASED ? "interactive" : "unverified", questions: ANTIGRAVITY_RELEASED ? "form" : "not-exposed",
    plans: "semantic-only", tools: "unverified",
    recovery: "unverified", usage: "unverified", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  dsh: {
    toolRefreshOnResume: true,
    displayName: "DeepSeek Harness", qualification: "pending", models: "explicit-provider-verified",
    permissions: "interactive", questions: "not-exposed", plans: "semantic-only", tools: "authenticated-mcp",
    recovery: "session-resume", usage: "unverified", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  claude: {
    toolRefreshOnResume: true,
    displayName: "Claude", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "interactive", questions: "form", plans: "native", tools: "authenticated-mcp",
    recovery: "session-load", usage: "reported", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  codex: {
    toolRefreshOnResume: true,
    displayName: "Codex", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "runner-policy", questions: "form", plans: "native", tools: "authenticated-mcp",
    recovery: "session-load", usage: "reported", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  grok: {
    toolRefreshOnResume: true,
    displayName: "Grok Build", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "interactive", questions: "form", plans: "native", tools: "authenticated-mcp",
    recovery: "session-load", usage: "unverified", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  cursor: {
    displayName: "Cursor", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "interactive", questions: "semantic-only", plans: "cursor-decision", tools: "authenticated-mcp",
    recovery: "session-load", usage: "unverified", steering: "unsupported", followUp: "controller-queue",
    artifacts: "references-pending",
    extensionRequests: ["cursor/ask_question", "cursor/create_plan", "cursor/update_todos", "cursor/task", "cursor/generate_image"],
    extensionNotifications: ["cursor/update_todos", "cursor/task", "cursor/generate_image", "cursor/subagent_update"],
  },
  copilot: {
    displayName: "GitHub Copilot", qualification: "pending", models: "explicit-provider-verified",
    permissions: "interactive", questions: "not-exposed", plans: "native", tools: "authenticated-mcp",
    recovery: "session-load", usage: "reported", steering: "unsupported", followUp: "controller-queue",
    artifacts: "references-pending", extensionRequests: [],
    extensionNotifications: ["github.com/copilot/sessionEvent"],
  },
  kimi: {
    displayName: "Kimi Code", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "interactive", questions: "semantic-only", plans: "semantic-only", tools: "authenticated-mcp",
    recovery: "unverified", usage: "unverified", steering: "unsupported", followUp: "controller-queue",
    artifacts: "policy_disabled", extensionRequests: [], extensionNotifications: [],
  },
  pi: {
    displayName: "Pi", qualification: "qualified", models: "explicit-provider-verified",
    permissions: "interactive", questions: "form", plans: "semantic-only", tools: "owned-extension",
    recovery: "session-load", usage: "reported", steering: "owned-extension-pending", followUp: "owned-extension-pending",
    artifacts: "references-pending", extensionRequests: [], extensionNotifications: ["paperclip/pi_notice"],
  },
};
for (const profile of Object.values(ACPX_CAPABILITY_PROFILES)) {
  Object.freeze(profile.extensionRequests);
  Object.freeze(profile.extensionNotifications);
  Object.freeze(profile);
}
Object.freeze(ACPX_CAPABILITY_PROFILES);

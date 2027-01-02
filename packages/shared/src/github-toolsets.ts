import { z } from "zod";

export const GITHUB_ADDITIONAL_TOOLSETS = [
  "code_quality",
  "code_security",
  "copilot",
  "copilot_automations",
  "copilot_issue_intents",
  "copilot_spaces",
  "dependabot",
  "discussions",
  "gists",
  "git",
  "github_support_docs_search",
  "governance",
  "labels",
  "notifications",
  "orgs",
  "projects",
  "secret_protection",
  "security_advisories",
  "stargazers",
] as const;

export type GitHubAdditionalToolset = (typeof GITHUB_ADDITIONAL_TOOLSETS)[number];

export const gitHubToolsetSelectionSchema = z.strictObject({
  mode: z.enum(["basic", "custom", "all"]),
  additionalToolsets: z.array(z.enum(GITHUB_ADDITIONAL_TOOLSETS)).max(GITHUB_ADDITIONAL_TOOLSETS.length),
}).refine(({ mode, additionalToolsets }) => mode === "custom" ? additionalToolsets.length > 0 : additionalToolsets.length === 0, {
  path: ["additionalToolsets"],
  message: "Select at least one additional toolset for Custom. Basic and All toolsets do not need additional selections.",
}).transform(({ mode, additionalToolsets }) => ({
  mode,
  additionalToolsets: [...new Set(additionalToolsets)].sort(),
}));

export type GitHubToolsetSelection = z.infer<typeof gitHubToolsetSelectionSchema>;

export const GITHUB_BASIC_TOOLSET_SELECTION: GitHubToolsetSelection = {
  mode: "basic",
  additionalToolsets: [],
};

export function readGitHubToolsetSelection(stored: unknown): GitHubToolsetSelection {
  const parsed = gitHubToolsetSelectionSchema.safeParse(stored);
  return parsed.success ? parsed.data : { ...GITHUB_BASIC_TOOLSET_SELECTION, additionalToolsets: [] };
}

export function gitHubToolsetHeader({ mode, additionalToolsets }: GitHubToolsetSelection): string {
  if (mode === "all") return "all";
  return ["default", "actions", ...additionalToolsets].join(",");
}

export function isHostedGitHubToolsetConnection(connection: {
  transport: string;
  config: Record<string, unknown>;
  transportConfig?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "mcp_remote"
    || (connection.config.sourceTemplateKey !== "github" && connection.transportConfig?.sourceTemplateKey !== "github")) return false;
  const endpoint = connection.config.url ?? connection.config.endpoint ?? connection.config.remoteUrl;
  if (typeof endpoint !== "string") return false;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  return url?.origin === "https://api.githubcopilot.com" &&
    (url.pathname === "/mcp/" || url.pathname === "/mcp") &&
    !url.search && !url.hash && !url.username && !url.password;
}

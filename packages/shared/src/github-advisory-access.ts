import { z } from "zod";
import { isHostedGitHubToolsetConnection } from "./github-toolsets.js";

export const GITHUB_REPOSITORY_ADVISORY_ACTION = "list_repository_security_advisories";
export const GITHUB_ORGANIZATION_ADVISORY_ACTION = "list_org_repository_security_advisories";

export function isHostedGitHubOrgAdvisoryAction(
  connection: Parameters<typeof isHostedGitHubToolsetConnection>[0],
  toolName: string | null,
) {
  return toolName === GITHUB_ORGANIZATION_ADVISORY_ACTION && isHostedGitHubToolsetConnection(connection);
}

export const githubAdvisoryRepositorySchema = z.string().trim()
  .regex(/^[a-zA-Z\d](?:[a-zA-Z\d-]{0,38})\/(?!\.{1,2}$)[a-zA-Z\d_.-]{1,100}$/, "Enter a GitHub repository as owner/repo")
  .transform(repository => repository.toLowerCase());

export const githubAdvisoryGrantSchema = z.object({
  mode: z.enum(["ask_first", "allowed"]),
  agentId: z.string().uuid(),
  repository: githubAdvisoryRepositorySchema,
});

export const githubAdvisoryAccessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off"), agentId: z.null(), repository: z.null() }),
  githubAdvisoryGrantSchema,
]);

export type GitHubAdvisoryAccess = z.infer<typeof githubAdvisoryAccessSchema>;

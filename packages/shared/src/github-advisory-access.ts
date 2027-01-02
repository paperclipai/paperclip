import { z } from "zod";

export const GITHUB_REPOSITORY_ADVISORY_ACTION = "list_repository_security_advisories";

export const githubAdvisoryRepositorySchema = z.string().trim()
  .regex(/^[a-z\d](?:[a-z\d-]{0,38})\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i, "Enter a GitHub repository as owner/repo")
  .transform(repository => repository.toLowerCase());

export const githubAdvisoryAccessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off"), agentId: z.null(), repository: z.null() }),
  z.object({
    mode: z.enum(["ask_first", "allowed"]),
    agentId: z.string().uuid(),
    repository: githubAdvisoryRepositorySchema,
  }),
]);

export type GitHubAdvisoryAccess = z.infer<typeof githubAdvisoryAccessSchema>;

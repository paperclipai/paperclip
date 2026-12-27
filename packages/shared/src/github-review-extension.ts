import { z } from "zod";
import type { GitHubReviewFinding } from "./types/chat-github.js";

export const GITHUB_REVIEW_EXTENSION_CAPABILITY = "github.reviews.extend";
export const MAX_GITHUB_REVIEW_EXTENSIONS = 4;
export const MAX_GITHUB_REVIEW_EXTENSION_CHARS = 1_000_000;

export const githubReviewExtensionsSchema = z
  .record(z.string().min(1).max(200), z.unknown())
  .superRefine((extensions, ctx) => {
    if (Object.keys(extensions).length > MAX_GITHUB_REVIEW_EXTENSIONS)
      ctx.addIssue({ code: "custom", message: `Send at most ${MAX_GITHUB_REVIEW_EXTENSIONS} extensions` });
    for (const [key, value] of Object.entries(extensions))
      if ((JSON.stringify(value)?.length ?? 0) > MAX_GITHUB_REVIEW_EXTENSION_CHARS)
        ctx.addIssue({ code: "custom", path: [key], message: `Extension exceeds ${MAX_GITHUB_REVIEW_EXTENSION_CHARS} JSON characters` });
  });

export interface GitHubReviewExtensionContext {
  companyId: string;
  endpointId: string;
  repository: { id: string; fullName: string };
  pullNumber: number;
  headSha: string;
}

export type GitHubReviewExtensionRequest = GitHubReviewExtensionContext & (
  | { phase: "instructions" }
  | {
      phase: "prepare";
      input: unknown;
      reviewedPaths: string[];
      files: Array<{ path: string; patch?: string }>;
      patchesOmitted: boolean;
    }
  | {
      phase: "publish";
      value: unknown;
      findings: Array<Pick<GitHubReviewFinding, "path" | "line" | "side" | "severity">>;
    }
);

export interface GitHubReviewExtensionLink {
  label: string;
  url: string;
}

export interface GitHubReviewExtensionResult {
  instructions?: string;
  value?: unknown;
  rejected?: string;
  link?: GitHubReviewExtensionLink;
}

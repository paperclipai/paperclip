import { z } from "zod";

/**
 * Ideas: agents suggest ways to make the company better (work to do, agents to
 * add, workflow changes). The board reads them on the Ideas page, biggest
 * effect first, and turns each into a task or dismisses it. The board also
 * writes the guidance that tells agents what to look for.
 */

export const IDEA_KINDS = ["work", "agent", "workflow", "other"] as const;
export type IdeaKind = (typeof IDEA_KINDS)[number];

export const IDEA_STATUSES = ["open", "accepted", "dismissed"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

export const IDEA_KIND_LABELS: Record<IdeaKind, string> = {
  work: "Work",
  agent: "Agent",
  workflow: "Workflow",
  other: "Other",
};

/** Agents rank by expected effect; the page sorts on it. */
export const IDEA_DEFAULT_SCORE = 50;
export const IDEA_GUIDANCE_MAX_LENGTH = 8_000;

/** What agents look for until the board writes its own guidance. */
export const DEFAULT_IDEA_GUIDANCE = [
  "Suggest an idea only from something you saw in your own work. Good ideas:",
  "- Work that would move a goal forward or unblock a task at risk.",
  "- A workflow change that would have prevented a retry, a failure or a long wait.",
  "- An agent the company should add, when the same kind of work keeps landing on the wrong agent.",
  "Say what it saves or unlocks in one line, with numbers when you have them.",
  "Skip anything already suggested, anything you can just do inside your task, and anything you would have to guess at.",
].join("\n");

export interface Idea {
  id: string;
  companyId: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  runId: string | null;
  kind: IdeaKind;
  title: string;
  why: string;
  impact: string | null;
  score: number;
  status: IdeaStatus;
  comment: string | null;
  issueId: string | null;
  resolvedByUserId: string | null;
  resolvedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface IdeaGuidance {
  companyId: string;
  prompt: string;
  /** True while the board has not saved its own guidance. */
  isDefault: boolean;
  updatedByUserId: string | null;
  updatedAt: Date | string | null;
}

/** Body an agent (or person) sends to suggest an idea. */
export const createIdeaSchema = z
  .object({
    kind: z.enum(IDEA_KINDS),
    title: z.string().trim().min(1).max(200),
    why: z.string().trim().min(1).max(2_000),
    impact: z.string().trim().min(1).max(200).optional().nullable(),
    score: z.number().int().min(0).max(100).optional(),
  })
  .strict();
export type CreateIdea = z.infer<typeof createIdeaSchema>;

/** A person accepts (optionally linking the task made from it), dismisses, or reopens an idea. */
export const updateIdeaSchema = z
  .object({
    status: z.enum(IDEA_STATUSES),
    comment: z.string().trim().max(2_000).optional().nullable(),
    issueId: z.string().uuid().optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.issueId && value.status !== "accepted") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["issueId"], message: "Only an accepted idea links a task" });
    }
  });
export type UpdateIdea = z.infer<typeof updateIdeaSchema>;

export const updateIdeaGuidanceSchema = z
  .object({
    prompt: z.string().max(IDEA_GUIDANCE_MAX_LENGTH),
  })
  .strict();
export type UpdateIdeaGuidance = z.infer<typeof updateIdeaGuidanceSchema>;

export const listIdeasQuerySchema = z.object({
  status: z.enum([...IDEA_STATUSES, "all"]).optional(),
});

/** The task a person makes from an idea: the idea's words, plus their comments. */
export function ideaTaskDescription(idea: Pick<Idea, "why" | "impact">, comment?: string | null): string {
  const parts = [idea.why.trim()];
  if (idea.impact?.trim()) parts.push(`Expected effect: ${idea.impact.trim()}`);
  if (comment?.trim()) parts.push(`Comments: ${comment.trim()}`);
  return parts.join("\n\n");
}

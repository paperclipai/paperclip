import { z } from "zod";

/**
 * Linear project bridge. One Paperclip project is linked by hand to one Linear
 * project; Linear is the record and each Linear issue in it is one task here.
 */

export interface LinearProjectLink {
  projectId: string;
  linearProjectId: string;
  linearProjectName: string;
  linearProjectUrl: string | null;
  linearTeamId: string;
  linearTeamKey: string;
  linkedAt: string;
  lastSyncAt: string | null;
  lastSyncStatus: "ok" | "partial" | "error" | null;
  lastSyncErrors: string[];
  lastSyncSummary: LinearBridgeSyncSummary | null;
}

export interface LinearBridgeSyncSummary {
  dryRun: boolean;
  /** Linear issues that would get (or got) a new Paperclip task. */
  create: number;
  /** Existing Paperclip tasks that reference a Linear id and were matched instead of duplicated. */
  match: number;
  /** Linked tasks where at least one field changed on either side. */
  update: number;
  /** Paperclip tasks created in the linked project that became new Linear issues. */
  createInLinear: number;
  /** Fields where both sides changed since the last sync; Linear won. */
  conflicts: number;
  commentsFromLinear: number;
  commentsToLinear: number;
  /** Archived or cancelled Linear issues with no task yet; left alone. */
  skipped: number;
  unchanged: number;
  errors: string[];
  /** Up to 20 Linear identifiers per bucket, for the dry-run report. */
  samples: { create: string[]; match: string[]; update: string[]; createInLinear: string[] };
}

export interface LinearIssueRef {
  issueId: string;
  linearIssueId: string;
  identifier: string;
  url: string;
}

export interface LinearProjectOption {
  id: string;
  name: string;
  url: string | null;
  teams: Array<{ id: string; key: string; name: string }>;
}

export const linkLinearProjectSchema = z.object({
  /** A Linear project URL (https://linear.app/<ws>/project/<slug>-<id>/...) or the project's id. */
  linearProject: z.string().trim().min(1).max(500),
  /** Needed only when the Linear project belongs to more than one team. */
  linearTeamId: z.string().trim().min(1).max(100).optional(),
}).strict();
export type LinkLinearProjectInput = z.infer<typeof linkLinearProjectSchema>;

export const linearBridgeSyncSchema = z.object({
  dryRun: z.boolean().optional(),
}).strict();
export type LinearBridgeSyncInput = z.infer<typeof linearBridgeSyncSchema>;

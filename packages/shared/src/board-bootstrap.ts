import { z } from "zod";
import { AI_BILLING_POLICIES, COMPANY_STATUSES, PAUSE_REASONS } from "./constants.js";
import { interactionResolverGovernanceSchema } from "./validators/company.js";
import type { BoardBootstrap } from "./types/board-bootstrap.js";
import type { Company } from "./types/company.js";

const companySnapshotSchema: z.ZodType<Company> = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().nullable(),
  status: z.enum(COMPANY_STATUSES),
  pauseReason: z.enum(PAUSE_REASONS).nullable(),
  pausedAt: z.coerce.date().nullable(),
  stopReason: z.string().nullable().optional(),
  stoppedAt: z.coerce.date().nullable().optional(),
  aiBillingPolicy: z.enum(AI_BILLING_POLICIES).optional(),
  issuePrefix: z.string().min(1),
  issueCounter: z.number(),
  budgetMonthlyCents: z.number(),
  spentMonthlyCents: z.number(),
  defaultResponsibleUserId: z.string().nullable(),
  defaultDecisionOwnerUserId: z.string().nullable().default(null),
  budgetOwnerUserId: z.string().nullable().default(null),
  requireBoardApprovalForNewAgents: z.boolean(),
  interactionResolverGovernance: interactionResolverGovernanceSchema,
  feedbackDataSharingEnabled: z.boolean(),
  feedbackDataSharingConsentAt: z.coerce.date().nullable(),
  feedbackDataSharingConsentByUserId: z.string().nullable(),
  feedbackDataSharingTermsVersion: z.string().nullable(),
  logoAssetId: z.string().nullable(),
  logoUrl: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const workspacePreferenceSnapshotSchema = z.object({
  userId: z.string().min(1),
  coordinatorWorkspaceEnabled: z.boolean(),
  timeZone: z.string().nullable().default(null),
  submitWithModEnter: z.boolean().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
});

const bootstrapSchema: z.ZodType<BoardBootstrap> = z.object({
  userId: z.string().min(1),
  companies: z.array(companySnapshotSchema),
  boardAccess: z.object({
    userId: z.string().min(1),
    isInstanceAdmin: z.boolean(),
    companyIds: z.array(z.string().min(1)),
  }),
  workspacePreference: workspacePreferenceSnapshotSchema.optional(),
});

/** An unusable optional projection falls back to the existing authenticated reads. */
export function readBoardBootstrap(value: unknown, userId: string): BoardBootstrap | undefined {
  const parsed = bootstrapSchema.safeParse(value);
  if (!parsed.success || parsed.data.userId !== userId || parsed.data.boardAccess.userId !== userId) {
    return undefined;
  }
  if (parsed.data.workspacePreference && parsed.data.workspacePreference.userId !== userId) {
    const { workspacePreference: _ignored, ...rest } = parsed.data;
    return rest;
  }
  return parsed.data;
}

import { z } from "zod";
import {
  AI_BILLING_POLICIES,
  COMPANY_STATUSES,
  ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES,
} from "../constants.js";
import { objectWithoutDefaults } from "./partial.js";

const logoAssetIdSchema = z.string().guid().nullable().optional();
const feedbackDataSharingTermsVersionSchema = z.string().min(1).nullable().optional();

const interactionResolverKindGovernanceSchema = z.object({
  defaultPolicy: z.enum(ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES).optional(),
  cap: z.enum(ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES).optional(),
}).strict();

export const interactionResolverGovernanceSchema = z.object({
  suggest_tasks: interactionResolverKindGovernanceSchema.optional(),
  ask_user_questions: interactionResolverKindGovernanceSchema.optional(),
  request_confirmation: interactionResolverKindGovernanceSchema.optional(),
  request_checkbox_confirmation: interactionResolverKindGovernanceSchema.optional(),
  request_item_verdicts: interactionResolverKindGovernanceSchema.optional(),
  request_decision_view: interactionResolverKindGovernanceSchema.optional(),
  connection_intent: interactionResolverKindGovernanceSchema.optional(),
}).strict().default({});

export const createCompanySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  budgetMonthlyCents: z.number().int().nonnegative().optional().default(0),
  defaultResponsibleUserId: z.string().min(1).nullable().optional(),
  aiBillingPolicy: z.enum(AI_BILLING_POLICIES).optional().default("allow_paid"),
});

export type CreateCompany = z.infer<typeof createCompanySchema>;

export const reportingLineHiringPolicySchema = z.object({
  enabled: z.boolean(),
  maxDepth: z.number().int().min(1).max(1000).default(10),
  maxDirectReports: z.number().int().min(1).max(1000).default(30),
}).strict();

export const updateCompanySchema = objectWithoutDefaults(
  createCompanySchema
    .partial()
    .extend({
      status: z.enum(COMPANY_STATUSES).optional(),
      spentMonthlyCents: z.number().int().nonnegative().optional(),
      // PAP-749 task 1d-lite: the default decision owner (a user). `null` clears
      // it, sending ownerless cards back to Unassigned.
      defaultDecisionOwnerUserId: z.string().min(1).nullable().optional(),
      // PAP-749 task 1d: the budget owner (a user). `null` leaves budget hard
      // stops in the Company view only.
      budgetOwnerUserId: z.string().min(1).nullable().optional(),
      requireBoardApprovalForNewAgents: z.boolean().optional(),
      reportingLineHiringPolicy: reportingLineHiringPolicySchema.optional(),
      interactionResolverGovernance: interactionResolverGovernanceSchema.optional(),
      feedbackDataSharingEnabled: z.boolean().optional(),
      feedbackDataSharingConsentAt: z.coerce.date().nullable().optional(),
      feedbackDataSharingConsentByUserId: z.string().min(1).nullable().optional(),
      feedbackDataSharingTermsVersion: feedbackDataSharingTermsVersionSchema,
      logoAssetId: logoAssetIdSchema,
    }),
);

export type UpdateCompany = z.infer<typeof updateCompanySchema>;

export const updateCompanyBrandingSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    logoAssetId: logoAssetIdSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined
      || value.description !== undefined
      || value.logoAssetId !== undefined,
    "At least one branding field must be provided",
  );

export type UpdateCompanyBranding = z.infer<typeof updateCompanyBrandingSchema>;

export const emergencyStopCompanySchema = z.object({
  reason: z.string().trim().max(500).optional().nullable(),
});

export type EmergencyStopCompany = z.infer<typeof emergencyStopCompanySchema>;

export const emergencyResumeCompanySchema = z.object({
  reason: z.string().trim().max(500).optional().nullable(),
});

export type EmergencyResumeCompany = z.infer<typeof emergencyResumeCompanySchema>;

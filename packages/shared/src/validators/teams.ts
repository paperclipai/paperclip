import { z } from "zod";
import {
  TEAM_DEFAULT_RESOURCE_VISIBILITIES,
  TEAM_MEMBER_ROLES,
  TEAM_MEMBER_SUBJECT_TYPES,
} from "../types/teams.js";

const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0" || normalized === "") return false;
  }
  return value;
}, z.boolean());

export const teamSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "Team slug must start with a lowercase letter or digit and contain only lowercase letters, digits, hyphens, or underscores");

export const teamDefaultResourceVisibilitySchema = z.enum(TEAM_DEFAULT_RESOURCE_VISIBILITIES);
export const teamMemberSubjectTypeSchema = z.enum(TEAM_MEMBER_SUBJECT_TYPES);
export const teamMemberRoleSchema = z.enum(TEAM_MEMBER_ROLES);

export const createTeamSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: teamSlugSchema.optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  icon: z.string().trim().max(64).nullable().optional(),
  color: z.string().trim().max(32).nullable().optional(),
  defaultResourceVisibility: teamDefaultResourceVisibilitySchema.optional(),
});
export type CreateTeamInput = z.infer<typeof createTeamSchema>;

export const updateTeamSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    slug: teamSlugSchema.optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    icon: z.string().trim().max(64).nullable().optional(),
    color: z.string().trim().max(32).nullable().optional(),
    defaultResourceVisibility: teamDefaultResourceVisibilitySchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided to update a team",
  });
export type UpdateTeamInput = z.infer<typeof updateTeamSchema>;

export const addTeamMemberSchema = z.object({
  subjectType: teamMemberSubjectTypeSchema,
  subjectId: z.string().trim().min(1).max(255),
  role: teamMemberRoleSchema.optional(),
});
export type AddTeamMemberInput = z.infer<typeof addTeamMemberSchema>;

export const updateTeamMemberSchema = z.object({
  role: teamMemberRoleSchema,
});
export type UpdateTeamMemberInput = z.infer<typeof updateTeamMemberSchema>;

export const listTeamsQuerySchema = z
  .object({
    includeArchived: queryBooleanSchema.optional(),
    breakGlass: queryBooleanSchema.optional(),
    subjectType: teamMemberSubjectTypeSchema.optional(),
    subjectId: z.string().trim().min(1).max(255).optional(),
  })
  .refine(
    (data) => (data.subjectType === undefined) === (data.subjectId === undefined),
    {
      message: "subjectType and subjectId must be provided together",
    },
  );
export type ListTeamsQuery = z.infer<typeof listTeamsQuerySchema>;

export const breakGlassQuerySchema = z.object({
  breakGlass: queryBooleanSchema.optional(),
});
export type BreakGlassQuery = z.infer<typeof breakGlassQuerySchema>;

import { z } from "zod";

export const AGENT_GROUP_NAME_MAX_LENGTH = 80;
export const AGENT_GROUP_DESCRIPTION_MAX_LENGTH = 500;
export const AGENT_GROUP_MEMBER_LIMIT = 200;

const agentGroupNameSchema = z.string().trim().min(1).max(AGENT_GROUP_NAME_MAX_LENGTH);
const agentGroupDescriptionSchema = z.string().trim().max(AGENT_GROUP_DESCRIPTION_MAX_LENGTH).nullable();
const agentGroupAgentIdsSchema = z.array(z.string().guid()).max(AGENT_GROUP_MEMBER_LIMIT);

export const createAgentGroupSchema = z.object({
  name: agentGroupNameSchema,
  description: agentGroupDescriptionSchema.optional(),
  agentIds: agentGroupAgentIdsSchema.optional(),
});

export type CreateAgentGroup = z.infer<typeof createAgentGroupSchema>;

export const updateAgentGroupSchema = z
  .object({
    name: agentGroupNameSchema.optional(),
    description: agentGroupDescriptionSchema.optional(),
  })
  .refine((patch) => patch.name !== undefined || patch.description !== undefined, {
    message: "Give a name or a description to change",
  });

export type UpdateAgentGroup = z.infer<typeof updateAgentGroupSchema>;

export const replaceAgentGroupMembersSchema = z.object({
  agentIds: agentGroupAgentIdsSchema,
});

export type ReplaceAgentGroupMembers = z.infer<typeof replaceAgentGroupMembersSchema>;

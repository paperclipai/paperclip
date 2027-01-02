import type { DotPairing, DuetConnection, DuetInvitation } from "@paperclipai/shared";
import { api } from "./client";

const invitations = (companyId: string) => `/companies/${companyId}/duet-invitations`;
const binding = (companyId: string, agentId: string) => `/companies/${companyId}/agents/${agentId}/duet-binding`;

export const duetInvitationsApi = {
  resume: (companyId: string, signal?: AbortSignal) => api.get<DuetInvitation | null>(invitations(companyId), { signal }),
  create: (companyId: string, name: string) => api.post<DuetInvitation>(invitations(companyId), { name }),
  connection: (companyId: string, agentId: string, signal?: AbortSignal) =>
    api.get<DuetConnection>(binding(companyId, agentId), { signal }),
  pair: (companyId: string, agentId: string, replaceBindingId?: string) =>
    api.post<DotPairing>(binding(companyId, agentId), { replaceBindingId }),
  revoke: (companyId: string, agentId: string, bindingId: string) =>
    api.delete<{ ok: true }>(binding(companyId, agentId), { bindingId }),
};

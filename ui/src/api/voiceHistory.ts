import type { VoiceCallHistoryEntry } from "@2kfi/shared";
import { api } from "./client";
export const voiceHistoryApi = {
  list: (companyId: string, endpointId: string) => api.get<VoiceCallHistoryEntry[]>(`/companies/${encodeURIComponent(companyId)}/voice-history/${encodeURIComponent(endpointId)}`, { cache: "no-store" }),
};

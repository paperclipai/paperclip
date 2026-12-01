import type {
  AgentRoom,
  AgentRoomDetail,
  CreateAgentRoom,
  PostAgentRoomMessage,
  UpdateAgentRoom,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const agentRoomsApi = {
  list: (companyId: string, options?: RequestOptions) =>
    api.get<AgentRoom[]>(`/companies/${encodeURIComponent(companyId)}/rooms`, options),
  get: (roomId: string, options?: RequestOptions) =>
    api.get<AgentRoomDetail>(`/rooms/${encodeURIComponent(roomId)}`, options),
  create: (companyId: string, payload: CreateAgentRoom) =>
    api.post<AgentRoomDetail>(`/companies/${encodeURIComponent(companyId)}/rooms`, payload),
  update: (roomId: string, payload: UpdateAgentRoom) =>
    api.patch<AgentRoomDetail>(`/rooms/${encodeURIComponent(roomId)}`, payload),
  archive: (roomId: string) => api.delete<{ ok: true }>(`/rooms/${encodeURIComponent(roomId)}`),
  postMessage: (roomId: string, payload: PostAgentRoomMessage) =>
    api.post<{ id: string }>(`/rooms/${encodeURIComponent(roomId)}/messages`, payload),
};

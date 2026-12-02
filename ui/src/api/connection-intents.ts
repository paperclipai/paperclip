import type {
  ConnectionIntentInteraction,
  ConnectionIntentSetupOptions,
} from "@paperclipai/shared";
import { api } from "./client";

export const connectionIntentsApi = {
  setupOptions: (interactionId: string, signal?: AbortSignal) =>
    api.get<ConnectionIntentSetupOptions>(
      `/connection-intents/${interactionId}/setup-options`,
      { signal, timeoutMs: 15_000 },
    ),
  setPhase: (
    interactionId: string,
    phase: ConnectionIntentInteraction["payload"]["phase"],
    setupAccess?: ConnectionIntentInteraction["payload"]["setupAccess"],
  ) =>
    api.post<ConnectionIntentInteraction>(
      `/connection-intents/${interactionId}/phase`,
      { phase, ...(setupAccess ? { setupAccess } : {}) },
    ),
  complete: (interactionId: string, connectionId: string) =>
    api.post<ConnectionIntentInteraction>(
      `/connection-intents/${interactionId}/complete`,
      { connectionId },
    ),
  decline: (interactionId: string, reason?: string) =>
    api.post<ConnectionIntentInteraction>(
      `/connection-intents/${interactionId}/decline`,
      reason ? { reason } : {},
    ),
};

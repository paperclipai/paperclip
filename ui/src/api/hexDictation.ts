import { api } from "./client";

export type HexDictationState = "not-installed" | "not-running" | "no-model" | "busy" | "ready";

export interface HexDictationStatus {
  installed: boolean;
  running: boolean;
  state: HexDictationState;
  message: string | null;
  detail: string | null;
  listening: boolean;
}

export interface HexDictationTranscript {
  text: string;
  heard: boolean;
}

export const hexDictationApi = {
  status: () => api.get<HexDictationStatus>("/hex-dictation/status"),
  open: () => api.post<HexDictationStatus>("/hex-dictation/open", {}),
  showWindow: () => api.post<{ ok: boolean }>("/hex-dictation/window", {}),
  start: () => api.post<{ ok: boolean }>("/hex-dictation/start", {}),
  stop: () => api.post<HexDictationTranscript>("/hex-dictation/stop", {}),
  cancel: () => api.post<{ ok: boolean }>("/hex-dictation/cancel", {}),
};

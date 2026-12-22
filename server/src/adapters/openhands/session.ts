import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type OpenHandsSession = {
  conversationId: string;
  serverUrl: string | null;
  workingDir: string | null;
};

export function readSession(raw: unknown): OpenHandsSession | null {
  const record = asRecord(raw);
  if (!record) return null;
  const conversationId = readString(record.conversationId) ?? readString(record.sessionId);
  if (!conversationId) return null;
  return {
    conversationId,
    serverUrl: readString(record.serverUrl),
    workingDir: readString(record.workingDir),
  };
}

function normalize(raw: unknown): Record<string, unknown> | null {
  const session = readSession(raw);
  if (!session) return null;
  return {
    conversationId: session.conversationId,
    ...(session.serverUrl ? { serverUrl: session.serverUrl } : {}),
    ...(session.workingDir ? { workingDir: session.workingDir } : {}),
  };
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize: normalize,
  serialize: normalize,
  getDisplayId(params) {
    return readSession(params)?.conversationId ?? null;
  },
};

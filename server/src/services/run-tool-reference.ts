import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { canonicalToolArguments, hashToolValue } from "./tool-content-guards.js";
import type { ToolGatewayDescriptor, ToolGatewaySession } from "./tool-gateway.js";

type DiscoveryPurpose = "operation" | "cursor";
export const maxCursorLength = 32 * 1024;

export function discoveryCodec(secret: string, session: ToolGatewaySession, purpose: DiscoveryPurpose) {
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "paperclip:run-tools:v1:" + purpose, 32));
  const scope = Buffer.from(JSON.stringify([
    session.companyId, session.agentId, session.runId, session.issueId, session.projectId,
    session.identityContextId ?? null, session.responsibleUserId ?? null,
  ]));
  return {
    seal(value: unknown) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(scope);
      const body = cipher.update(JSON.stringify(value), "utf8");
      return "v1." + Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()]).toString("base64url");
    },
    open(token: string): unknown {
      if (typeof token !== "string" || token.length > (purpose === "cursor" ? maxCursorLength : 4096) || !token.startsWith("v1.")) return null;
      const data = Buffer.from(token.slice(3), "base64url");
      if (data.length < 29 || data.toString("base64url") !== token.slice(3)) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
        decipher.setAAD(scope);
        decipher.setAuthTag(data.subarray(-16));
        return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString("utf8"));
      } catch {
        return null;
      }
    },
  };
}

export type DiscoveryCodec = ReturnType<typeof discoveryCodec>;

export function schemaChunk(tool: ToolGatewayDescriptor, offset: number, limit: number) {
  const schema = canonicalToolArguments(tool.parametersSchema);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= schema.length ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 64 * 1024) return null;
  const end = offset + limit;
  return { name: tool.name, schemaJson: schema.slice(offset, end), nextSchemaOffset: end < schema.length ? end : null };
}

export function operationDigest(tool: ToolGatewayDescriptor) {
  const schema = hashToolValue(tool.parametersSchema);
  const projection = hashToolValue([tool.name, tool.displayName, tool.operationDescription ?? tool.description, tool.risk, schema]);
  return hashToolValue([
    tool.connectionId, tool.catalogEntryId, tool.applicationId, tool.providerType, tool.upstreamToolName,
    tool.versionHash || projection, tool.schemaHash || schema, projection,
  ]);
}

export function runToolReference(codec: DiscoveryCodec, tool: ToolGatewayDescriptor) {
  if (tool.providerType === "paperclip_plugin") return codec.seal(["plugin", tool.name, operationDigest(tool)]);
  if (!tool.connectionId || !tool.catalogEntryId) throw new Error("Missing tool identity");
  return codec.seal([tool.catalogEntryId, operationDigest(tool)]);
}

export function readRunToolReference(codec: DiscoveryCodec, ref: string) {
  const value = codec.open(ref);
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return null;
  if (value.length === 3 && value[0] === "plugin") return { pluginName: value[1] as string, digest: value[2] as string };
  if (value.length !== 2) return null;
  return { catalogEntryId: value[0] as string, digest: value[1] as string };
}

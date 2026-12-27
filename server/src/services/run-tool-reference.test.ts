import { describe, expect, it } from "vitest";
import type { ToolGatewayDescriptor, ToolGatewaySession } from "./tool-gateway.js";
import { discoveryCodec, operationDigest, readRunToolReference, runToolReference, schemaChunk } from "./run-tool-reference.js";

const session: ToolGatewaySession = {
  id: "session", token: "", companyId: "company", agentId: "agent", runId: "run", issueId: "task",
  projectId: "project", identityContextId: "intent", responsibleUserId: "owner", createdAt: new Date(), expiresAt: new Date(),
};
const action: ToolGatewayDescriptor = {
  name: "example", displayName: "Example", description: "Look up an issue", pluginId: "example",
  connectionId: "connection", catalogEntryId: "entry", upstreamToolName: "get_issue", providerType: "mcp_remote_http",
  parametersSchema: { type: "object", properties: { number: { type: "number" } } }, risk: "read",
  versionHash: "version", schemaHash: "schema",
};
const codec = discoveryCodec("test", session, "operation");

describe("run tool references", () => {
  it("survives a process restart with the same authority and rejects repurposed or corrupted references", () => {
    const ref = runToolReference(codec, action);
    const read = (binding: ToolGatewaySession) => readRunToolReference(discoveryCodec("test", binding, "operation"), ref);
    expect(read({ ...session, id: "reopened" })).toEqual({ catalogEntryId: "entry", digest: operationDigest(action) });
    for (const field of ["companyId", "agentId", "issueId", "runId", "projectId", "responsibleUserId", "identityContextId"]) {
      expect(read({ ...session, [field]: "another" })).toBeNull();
    }
    expect(readRunToolReference(discoveryCodec("other", session, "operation"), ref)).toBeNull();
    expect(readRunToolReference(discoveryCodec("test", session, "cursor"), ref)).toBeNull();
    for (const value of ["", "example", ref + "!", ref.slice(0, -4), ref.replace("v1.", "v2."), "v1." + "a".repeat(5000)]) {
      expect(readRunToolReference(codec, value)).toBeNull();
    }
  });

  it("compares both published hashes and the effective operation independently", () => {
    for (const change of [
      { catalogEntryId: "replacement" }, { applicationId: "other" }, { connectionId: "other" },
      { upstreamToolName: "renamed" }, { name: "replacement" }, { versionHash: "v2" }, { schemaHash: "v2" },
      { risk: "write" as const }, { description: "Write an issue" }, { parametersSchema: { type: "string" } },
    ]) expect(operationDigest({ ...action, ...change })).not.toBe(operationDigest(action));
    expect(operationDigest({ ...action, parametersSchema: { properties: { number: { type: "number" } }, type: "object" } }))
      .toBe(operationDigest(action));
  });

  it("keeps byte order consistent when a provider reorders keys between schema reads", () => {
    const reordered = { ...action, parametersSchema: { properties: { number: { type: "number" } }, type: "object" } };
    const first = schemaChunk(action, 0, 12)!;
    const last = schemaChunk(reordered, first.nextSchemaOffset!, 1000)!;
    expect(last.nextSchemaOffset).toBeNull();
    expect(JSON.parse(first.schemaJson + last.schemaJson)).toEqual(action.parametersSchema);
    expect(schemaChunk(action, -1, 12)).toBeNull();
    expect(schemaChunk(action, 0, 65537)).toBeNull();
  });

  it("derives an effective contract when a provider omits hashes", () => {
    const derived = { ...action, versionHash: undefined, schemaHash: null };
    expect(operationDigest(derived)).not.toBe(operationDigest({ ...derived, parametersSchema: {} }));
    expect(operationDigest(derived)).not.toBe(operationDigest({ ...derived, risk: "destructive" }));
  });
});

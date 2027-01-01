import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { savedSkillFixture, savedSkillReadAssignment, savedSkillReadReceipts } from "./saved-skill-use-evidence.js";

type Row = Record<string, any>;
const fixture = savedSkillFixture("library-loader", "62ff548dfec748da8fef6d5fbf6cc23d");
const binding = { companyId: "company", agentId: "agent", runId: "run" };
const key = `company/${binding.companyId}/${fixture.slug}`;

function observations(sourceFixture = fixture) {
  const skill = { id: "skill", key, currentVersionId: "version" };
  const assignments = { entries: [{ key, versionId: "version" }] };
  const run: Row = { ...binding, id: binding.runId, runtimeMode: "native", runnerInstanceId: "runner", nativeSessionId: "session",
    contextSnapshot: { skillSelectionSnapshot: true, skillVersions: { [key]: "version" } },
    runnerProfileJson: { nativeExecutionInput: { provider: { kind: "opencode" }, runtimeContext: { skills: assignments.entries } } } };
  // Shape of a retained native library load. All identities and source bytes are synthetic.
  const result: Row = { id: skill.id, skillId: skill.id, key, name: sourceFixture.name, slug: sourceFixture.slug,
    versionId: "version", sourceType: "managed", trustLevel: "markdown_only", compatibility: "compatible",
    description: "Make a receipt using this saved procedure.", instruction: "Use this versionId for further pages and referenced files.",
    path: "SKILL.md", text: sourceFixture.markdown, byteSize: Buffer.byteLength(sourceFixture.markdown),
    sha256: createHash("sha256").update(sourceFixture.markdown).digest("hex"), nextOffset: null,
    files: [{ kind: "skill", path: "SKILL.md" }], fileCount: 1, nextFileOffset: null };
  const output = JSON.stringify({ type: "inputText", text: JSON.stringify(result) });
  const events: Row[] = ["started", "progressed", "completed"].map((phase, index) => {
    const eventType = `tool.execution.${phase}`;
    return { ...binding, seq: index + 1, eventType, protocolSchemaVersion: 1,
      sourceInstanceId: "runner", sourceSeq: index + 1, sourceEventId: `event-${index}`,
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceKind: "runner",
        ...binding, sourceInstanceId: "runner", sourceSeq: index + 1, sourceEventId: `event-${index}`,
        normalizedSessionId: "session", turnId: "turn", itemId: "item", eventType,
        payload: { schema: "paperclip.tool.execution.v1", executionId: "load", name: "paperclip_load_skill",
          transport: "builtin", operation: "unknown", readOnly: false, target: null,
          status: phase === "completed" ? "completed" : "running", output: phase === "completed" ? output : "",
          outputBytes: phase === "completed" ? Buffer.byteLength(output) : 0, outputTruncated: false } } } };
  });
  return { skill, assignments, run, events };
}
type Observations = ReturnType<typeof observations>;
const completed = (v: Observations) => v.events.find(row => row.eventType === "tool.execution.completed")!.payload.prpEvent.payload;
const read = (v: Observations, sourceFixture = fixture) => savedSkillReadReceipts(v.events, binding, sourceFixture, undefined,
  savedSkillReadAssignment(v.skill, v.assignments, v.run), v.run);
function result(v: Observations, change: (r: Row) => void) {
  const p = completed(v), wrapper = JSON.parse(p.output), value = JSON.parse(wrapper.text);
  change(value); wrapper.text = JSON.stringify(value); p.output = JSON.stringify(wrapper);
}

describe("saved-skill native library load", () => {
  it("accepts the complete library source read despite the proxy's unknown operation and false read-only hint", () => {
    expect(read(observations())).toEqual([{ runId: "run", executionId: "load", seq: 3 }]);
  });
  it("accepts retained event payloads that omit null targets", () => {
    const v = observations();
    for (const row of v.events) delete row.payload.prpEvent.payload.target;
    expect(read(v)).toHaveLength(1);
  });
  it.each(["1: ", "2|", "3→"])("preserves literal source prefixes %s", prefix => {
    const procedure = `${prefix}${fixture.procedure}`;
    const sourceFixture = { ...fixture, procedure, markdown: fixture.markdown.replace(fixture.procedure, procedure) };
    expect(read(observations(sourceFixture), sourceFixture)).toHaveLength(1);
  });
  it.each([
    ["skill id", (v: Observations) => result(v, r => { r.skillId = "foreign"; })],
    ["id alias", (v: Observations) => result(v, r => { r.id = "foreign"; })],
    ["key", (v: Observations) => result(v, r => { r.key = "foreign"; })],
    ["version", (v: Observations) => result(v, r => { r.versionId = "foreign"; })],
    ["path", (v: Observations) => result(v, r => { r.path = "other.md"; })],
    ["partial page", (v: Observations) => result(v, r => { r.nextOffset = 6000; })],
    ["missing pagination", (v: Observations) => result(v, r => { delete r.nextOffset; })],
    ["checksum", (v: Observations) => result(v, r => { r.sha256 = "0".repeat(64); })],
    ["source bytes", (v: Observations) => result(v, r => { r.byteSize++; })],
    ["partial content", (v: Observations) => result(v, r => { r.text = fixture.procedure; })],
    ["extra content", (v: Observations) => result(v, r => { r.text += "extra"; })],
    ["failed result", (v: Observations) => result(v, r => { r.outcome = "failed"; })],
    ["wrong source", (v: Observations) => result(v, r => { r.sourceType = "local_path"; })],
    ["wrong inventory", (v: Observations) => result(v, r => { r.files[0].path = "other.md"; })],
    ["incomplete inventory", (v: Observations) => result(v, r => { r.nextFileOffset = 50; })],
    ["missing start", (v: Observations) => { v.events.shift(); }],
    ["duplicate start", (v: Observations) => { v.events.push(structuredClone(v.events[0]!)); }],
    ["duplicate completion", (v: Observations) => { v.events.push(structuredClone(v.events[2]!)); }],
    ["foreign company", (v: Observations) => { v.events[2]!.companyId = "foreign"; }],
    ["foreign agent", (v: Observations) => { v.events[2]!.agentId = "foreign"; }],
    ["foreign run", (v: Observations) => { v.events[2]!.runId = "foreign"; }],
    ["foreign envelope run", (v: Observations) => { v.events[2]!.payload.prpEvent.runId = "foreign"; }],
    ["foreign runner", (v: Observations) => { v.run.runnerInstanceId = "foreign"; }],
    ["foreign session", (v: Observations) => { v.run.nativeSessionId = "foreign"; }],
    ["foreign turn", (v: Observations) => { v.events[0]!.payload.prpEvent.turnId = "foreign"; }],
    ["foreign item", (v: Observations) => { v.events[0]!.payload.prpEvent.itemId = "foreign"; }],
    ["foreign call", (v: Observations) => { v.events[0]!.payload.prpEvent.payload.executionId = "foreign"; }],
    ["unordered source", (v: Observations) => { v.events[0]!.sourceSeq = v.events[0]!.payload.prpEvent.sourceSeq = 4; }],
    ["failed completion", (v: Observations) => { completed(v).status = "failed"; }],
    ["truncated completion", (v: Observations) => { completed(v).outputTruncated = true; }],
    ["shell copy", (v: Observations) => { for (const row of v.events) row.payload.prpEvent.payload.name = "bash"; }],
    ["other tool", (v: Observations) => { for (const row of v.events) row.payload.prpEvent.payload.name = "paperclip_read_document"; }],
    ["wrong transport", (v: Observations) => { completed(v).transport = "process"; }],
    ["unexpected target", (v: Observations) => { completed(v).target = "/other/SKILL.md"; }],
    ["mutating operation", (v: Observations) => { completed(v).operation = "edit"; }],
    ["unselected version", (v: Observations) => { v.run.contextSnapshot.skillVersions[key] = "foreign"; }],
    ["missing selection", (v: Observations) => { v.run.contextSnapshot.skillSelectionSnapshot = false; }],
    ["API version mismatch", (v: Observations) => { v.assignments.entries[0]!.versionId = "foreign"; }],
    ["missing skill id", (v: Observations) => { v.skill.id = ""; }],
    ["wrong run owner", (v: Observations) => { v.run.agentId = "foreign"; }],
    ["invalid wrapper", (v: Observations) => { completed(v).output = fixture.markdown; }],
  ] as const)("rejects %s", (_label, change) => {
    const v = observations(); change(v);
    const p = completed(v); p.outputBytes = Buffer.byteLength(p.output);
    expect(read(v)).toEqual([]);
  });
  it("rejects a completion with an incorrect output byte count", () => {
    const v = observations(); completed(v).outputBytes++; expect(read(v)).toEqual([]);
  });
});

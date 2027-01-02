import { describe, expect, it } from "vitest";
import { executeRunnerApi, type RunnerApiIo } from "./runner-api-client.js";

const context = { companyId: "company-a", issueId: "issue-a", runId: "run-a", workMode: "standard" };
const projects = "GET /api/companies/{companyId}/projects";
const io = (fetcher: typeof fetch): RunnerApiIo => ({
  apiUrl: "http://127.0.0.1:3100", token: "private-agent-token", fetch: fetcher,
  readFile: async () => { throw new Error("not an upload"); },
  saveResponse: async () => { throw new Error("not saved"); },
});

describe("responseText whole-body reads", () => {
  it("returns parsed JSON when one responseText window holds the whole body", async () => {
    const body = JSON.stringify({ projects: [{ id: "a" }] });
    const whole = await executeRunnerApi({ operationId: projects, responseText: { offsetBytes: 0 } }, context,
      io(async () => new Response(body, { headers: { "content-type": "application/json" } })));
    expect(whole).toMatchObject({ ok: true, data: { projects: [{ id: "a" }] },
      responseText: { offsetBytes: 0, nextOffsetBytes: null, totalBytes: Buffer.byteLength(body) } });
    const partial = await executeRunnerApi({ operationId: projects, responseText: { offsetBytes: 0, limitBytes: 4 } }, context,
      io(async () => new Response(body, { headers: { "content-type": "application/json" } })));
    expect(partial).toMatchObject({ ok: true, data: body.slice(0, 4),
      responseText: { offsetBytes: 0, nextOffsetBytes: 4, totalBytes: Buffer.byteLength(body) } });
    const scalar = await executeRunnerApi({ operationId: projects, responseText: { offsetBytes: 0 } }, context,
      io(async () => new Response(JSON.stringify("123"), { headers: { "content-type": "application/json" } })));
    expect(scalar).toMatchObject({ ok: true, data: '"123"',
      responseText: { offsetBytes: 0, nextOffsetBytes: null, totalBytes: 5 } });
  });
});

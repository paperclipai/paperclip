import { expect, it } from "vitest";
import { sshRunStopIdentity, verifySshRunStopProof } from "../services/ssh-run-termination.js";

const spec = { host: "fixture.invalid", port: 22, username: "fixture", remoteWorkspacePath: "/work",
  privateKey: null, knownHosts: null, strictHostKeyChecking: true };
const environment = { id: "environment", companyId: "company" };
const run = { id: "run", companyId: "company", agentId: "agent", issueId: "task", status: "cancelled" };
const lease = { companyId: "company", heartbeatRunId: "run", environmentId: "environment", issueId: "task",
  provider: "ssh", providerLeaseId: "ssh://fixture@fixture.invalid:22/work",
  metadata: { agentId: "agent", host: spec.host, port: spec.port, username: spec.username, remoteCwd: "/work" } };
const identity = sshRunStopIdentity(lease, run, environment, spec);
const proof = { schema: "paperclip.ssh-stop.v1", state: "stopped", ...identity, uid: 1000,
  method: "subreaper", processes: [{ pid: 123, startTicks: "456" }] };

it("accepts only the stored run and target, then validates the remote proof", () => {
  expect(identity).toEqual({ runId: "run", companyId: "company", agentId: "agent", username: "fixture" });
  expect(verifySshRunStopProof(proof, identity)).toEqual({ uid: 1000, method: "subreaper", processes: proof.processes });
});
it.each(["id", "companyId", "agentId", "issueId", "status"])("refuses changed run %s", key => {
  expect(() => sshRunStopIdentity(lease, { ...run, [key]: "other" }, environment, spec)).toThrow("ownership mismatch");
});
it.each(["id"])("refuses changed environment %s", key => {
  expect(() => sshRunStopIdentity(lease, run, { ...environment, [key]: "other" }, spec)).toThrow("ownership mismatch");
});
it.each(["host", "port", "username"])("refuses changed SSH target %s", key => {
  expect(() => sshRunStopIdentity(lease, run, environment, { ...spec, [key]: key === "port" ? 23 : "other" })).toThrow("target changed");
});
it("refuses an absent run or a different recorded physical lease", () => {
  expect(() => sshRunStopIdentity(lease, undefined, environment, spec)).toThrow();
  expect(() => sshRunStopIdentity({ ...lease, providerLeaseId: "other" }, run, environment, spec)).toThrow();
});
it.each([null, { ...proof, companyId: "other" }, { ...proof, runId: "other" }, { ...proof, agentId: "other" },
  { ...proof, username: "other" }, { ...proof, state: "running" }, { ...proof, method: "unknown" },
  { ...proof, uid: -1 }, { ...proof, processes: [{ pid: 0, startTicks: "456" }] },
  { ...proof, processes: [{ pid: 123, startTicks: "invalid" }] }])("refuses unbound or invalid stop evidence %#", value => {
  expect(() => verifySshRunStopProof(value, identity)).toThrow("proof mismatch");
});

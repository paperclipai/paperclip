import { describe, expect, it } from "vitest";
import { NATIVE_PROBE_CHECK_CODES, NEW_COMPANY_MODEL, NativeProofFailure, nativeProbeCause, nativeProbeFailureReason, nativeSetupRequest, requireNativeFirstAgentProof } from "./identity-new-company-native-proof.js";
import { IDENTITY_PRIVATE_STEPS } from "./identity-private-browser-steps.js";
import { aiRoutingModel, isAiRoutingCompatible } from "../../../packages/shared/src/ai-provider-routing.js";
import { createAiConnectionSchema } from "../../../packages/shared/src/ai-connections.js";
import { resolveRouteOnboardingOptions } from "../../../ui/src/lib/onboarding-route.js";
import { DEFAULT_AGENT_ROLE } from "../../../ui/src/lib/onboarding-agent-role.js";
type Proof = Parameters<typeof requireNativeFirstAgentProof>[0];
const companyId = "11111111-1111-4111-8111-111111111111", agentId = "22222222-2222-4222-8222-222222222222";
function proof(): Proof {
  const binding = { provider: "openrouter", method: "api_key", mode: "delegated", connectionId: "connection", grantId: "grant" };
  const request = { companyId, agentId, environmentId: "local-target", adapterType: "codex_local", provider: "", model: NEW_COMPANY_MODEL, binding, containsCredential: false };
  // Synthetic projections of the actual public DTOs. No API, grant or agent is created.
  return {
    company: { id: companyId, name: "Website business", issuePrefix: "WEB", defaultResponsibleUserId: "human" },
    agent: { id: agentId, companyId, name: "CEO", role: "general", adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: NEW_COMPANY_MODEL }, runtimeConfig: { aiConnection: binding, heartbeat: { enabled: false } }, defaultEnvironmentId: "local-target", lifecycleState: "ready", status: "idle" },
    humanId: "human", environment: { id: "local-target", driver: "local" }, savedSetupAgentId: agentId,
    probes: [{ ...request, agentId: "", sequence: 1, httpStatus: 200, resultAdapterType: "paperclip_runner", status: "pass", checks: [{ code: "codex_hello_probe_passed", level: "info" }] }],
    hires: [{ ...request, environmentId: "", sequence: 2, httpStatus: 201, resultAgentId: agentId }], connection: { connectionId: "connection", grantId: "grant" },
    accounts: { currentUserId: "human", canManageConnections: true, connections: [{ id: "connection", grantId: "grant", companyId, provider: "openrouter", method: "api_key", name: "My OpenRouter", status: "connected", ownership: "personal", ownerUserId: "human", isDefault: false,
      routing: { kind: "openrouter", protocol: "responses", auth: "bearer", models: [{ id: NEW_COMPANY_MODEL }] } }] },
    grants: { currentUserId: "human", connection: { id: "connection", uid: "connection" }, grants: [{ id: "grant", connectionId: "connection", companyId, kind: "user", subjectUserId: "human", status: "active" }] },
    installs: [{ companyId, connectionId: "connection", targetType: "agent", targetId: agentId }],
  } as unknown as Proof;
}
describe("native first-agent public setup custody", () => {
  it("accepts the wizard's saved agent, account, local model test and hire", () => expect(() => requireNativeFirstAgentProof(proof())).not.toThrow());
  it("names a not-yet-ready agent by its closed lifecycle and status values", () => {
    const reason = (mutate: (p: Proof) => void) => { const p = proof(); mutate(p); try { requireNativeFirstAgentProof(p); } catch (error) { return (error as NativeProofFailure).reason; } return null; };
    expect(reason(p => { p.agent.lifecycleState = "verifying"; })).toBe("agent-lifecycle-verifying");
    expect(reason(p => { p.agent.lifecycleState = "pending_approval"; })).toBe("agent-lifecycle-pending-approval");
    expect(reason(p => { p.agent.status = "error"; })).toBe("agent-status-error");
    expect(reason(p => { p.agent.lifecycleState = "not-a-state"; })).toBe("agent-lifecycle-unknown");
  });
  for (const [name, mutate] of Object.entries<(p: Proof) => void>({
    "remote target": p => { p.environment.driver = "remote"; },
    "wrong selected target": p => { p.probes[0]!.environmentId = "other"; },
    "wrong company": p => { p.probes[0]!.companyId = "other"; },
    "foreign setup agent": p => { p.probes[0]!.agentId = "other"; },
    "foreign hired agent": p => { p.hires[0]!.agentId = "other"; },
    "hire without the saved draft": p => { p.hires[0]!.agentId = ""; },
    "hire on another target": p => { p.hires[0]!.environmentId = "other"; },
    "untargeted probe": p => { p.probes[0]!.environmentId = ""; },
    "wrong adapter": p => { p.probes[0]!.adapterType = "claude_local"; },
    "wrong result": p => { p.probes[0]!.resultAdapterType = "claude_local"; },
    "wrong saved runtime": p => { p.agent.adapterConfig.provider = "opencode"; },
    "wrong model": p => { p.probes[0]!.model = "openrouter/other"; },
    "key validation only": p => { p.probes[0]!.checks = [{ code: "ai_connection_api_key_reverified", level: "info" }]; },
    "wrong hello": p => { p.probes[0]!.checks = [{ code: "claude_hello_probe_passed", level: "info" }]; },
    "probe denied": p => { p.probes[0]!.httpStatus = 403; },
    "warning probe": p => { p.probes[0]!.status = "warn"; },
    "probe error": p => { p.probes[0]!.checks.push({ code: "adapter_auth_missing", level: "error" }); },
    "missing probe": p => { p.probes = []; },
    "second probe": p => { p.probes.push(p.probes[0]!); },
    "late probe": p => { p.probes[0]!.sequence = 3; },
    "missing chronology": p => { p.probes[0]!.sequence = Number.NaN; },
    "foreign account tested": p => { p.probes[0]!.binding = { ...p.probes[0]!.binding!, mode: "delegated", connectionId: "other", grantId: "grant" }; },
    "default-account substitution": p => { p.probes[0]!.binding = { provider: "openrouter", method: "api_key", mode: "responsible_user" }; },
    "raw credential in test": p => { p.probes[0]!.containsCredential = true; },
    "duplicate hire": p => { p.hires.push(p.hires[0]!); },
    "different hire model": p => { p.hires[0]!.model = "other"; },
    "hire replaces setup": p => { p.hires[0]!.resultAgentId = "other"; },
    "hire denied": p => { p.hires[0]!.httpStatus = 403; },
    "final different company": p => { p.agent.companyId = "other"; },
    "role the wizard does not assign": p => { p.agent.role = "ceo"; },
    "not ready": p => { p.agent.lifecycleState = "setup"; },
    "wrong saved model": p => { p.agent.adapterConfig.model = "other"; },
    "foreign saved environment": p => { p.agent.defaultEnvironmentId = "other"; },
    "enabled first work": p => { p.agent.runtimeConfig.heartbeat = { enabled: true }; },
    "foreign saved grant": p => { p.agent.runtimeConfig.aiConnection = { provider: "openrouter", method: "api_key", mode: "delegated", connectionId: "connection", grantId: "other" }; },
    "other responsible person": p => { p.company.defaultResponsibleUserId = "other"; },
    "other signed-in person": p => { p.accounts.currentUserId = "other"; },
    "shared account": p => { p.accounts.connections[0]!.ownership = "shared"; },
    "unavailable account": p => { p.accounts.connections[0]!.status = "needs_attention"; },
    "foreign account owner": p => { p.accounts.connections[0]!.ownerUserId = "other"; },
    "wrong route protocol": p => { p.accounts.connections[0]!.routing!.protocol = "chat"; },
    "wrong catalog model": p => { p.accounts.connections[0]!.routing!.models[0]!.id = "other"; },
    "no public grant": p => { p.grants.grants = []; },
    "foreign grant": p => { p.grants.grants[0]!.companyId = "other"; },
    "other grant owner": p => { p.grants.grants[0]!.subjectUserId = "other"; },
    "revoked grant": p => { p.grants.grants[0]!.status = "revoked"; },
    "no installation": p => { p.installs = []; },
    "company-wide access": p => { p.installs[0]!.targetType = "company"; p.installs[0]!.targetId = companyId; },
    "other agent access": p => { p.installs[0]!.targetId = "other"; },
  })) it(`rejects ${name}`, () => { const p = proof(); mutate(p); expect(() => requireNativeFirstAgentProof(p)).toThrow(); });
  it("normalizes the existing public test and hire shapes without exposing raw credentials", () => {
    const p = proof(); const config = { model: NEW_COMPANY_MODEL };
    expect(nativeSetupRequest({ companyId, adapterType: "paperclip_runner", sequence: 1, body: { agentId, environmentId: "local-target", adapterConfig: config, aiConnection: p.agent.runtimeConfig.aiConnection } }, "synthetic-private-key"))
      .toMatchObject({ agentId, environmentId: "local-target", containsCredential: false, binding: p.agent.runtimeConfig.aiConnection });
    const result = nativeSetupRequest({ companyId, adapterType: "paperclip_runner", sequence: 2, body: { setupAgentId: agentId, defaultEnvironmentId: "local-target", adapterConfig: { ...config, env: { OPENROUTER_API_KEY: "synthetic-private-key" } }, runtimeConfig: p.agent.runtimeConfig } }, "synthetic-private-key");
    expect(result).toMatchObject({ agentId, environmentId: "local-target", containsCredential: true }); expect(JSON.stringify(result)).not.toContain("synthetic-private-key");
  });
});
describe("closed first-agent model test failure", () => {
  const probe = (code: string, level = "error", status = "fail", httpStatus = 200) => ({ httpStatus, status, checks: [{ code: "ai_connection_tested", level: "info" }, { code, level }] });
  it("reports nothing for a passing test", () => expect(nativeProbeFailureReason(probe("codex_hello_probe_passed", "info", "pass"))).toBeUndefined());
  it("names each known failing check through a step the parent will echo", () => {
    for (const code of NATIVE_PROBE_CHECK_CODES) {
      const step = `new-company-test-${nativeProbeFailureReason(probe(code))}`;
      expect(step).toBe(`new-company-test-${code.replaceAll("_", "-")}`);
      expect(IDENTITY_PRIVATE_STEPS).toContain(step);
    }
    for (const step of IDENTITY_PRIVATE_STEPS) expect(step).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });
  it("prefers the failing check over a warning and reports a warning-only test", () => {
    expect(nativeProbeFailureReason({ httpStatus: 200, status: "fail", checks: [{ code: "codex_hello_probe_timed_out", level: "warn" }, { code: "adapter_auth_missing", level: "error" }] })).toBe("adapter-auth-missing");
    expect(nativeProbeFailureReason(probe("codex_hello_probe_unexpected_output", "warn", "warn"))).toBe("codex-hello-probe-unexpected-output");
  });
  it("never echoes an unlisted code or a refused request's body", () => {
    expect(nativeProbeFailureReason(probe("synthetic-private-key"))).toBe("unlisted");
    expect(nativeProbeFailureReason(probe("synthetic-private-key", "error", "", 422))).toBe("http-client-error");
    expect(nativeProbeFailureReason(probe("synthetic-private-key", "error", "", 500))).toBe("http-server-error");
  });
  it("separates a blocked process sandbox from other generic failures without keeping the message", () => {
    const cause = nativeProbeCause([{ level: "error", message: "error creating thread: fs sandbox helper failed: bwrap: synthetic-private-key" }]);
    expect(cause).toBe("process-sandbox");
    expect(nativeProbeFailureReason({ ...probe("codex_hello_probe_failed"), cause })).toBe("cause-process-sandbox");
    expect(nativeProbeCause([{ level: "error", message: "synthetic-private-key" }])).toBeUndefined();
    expect(nativeProbeCause([{ level: "info", message: "bwrap" }])).toBeUndefined();
  });
  it.each([
    ["state-database", "failed to start Codex provider: Codex initialize process exited before responding stderrTail=\"Error: failed to initialize sqlite state runtime under /private/home: unable to open database file\""],
    ["codex-startup", "failed to start Codex provider: Codex initialize process exited before responding"],
    ["session-open", "runnerd exited while waiting for session.open"],
  ])("separates a failed session open into %s", (expected, message) => {
    const text = `PRP command session.open failed: ${JSON.stringify({ result: { message } })}`;
    expect(nativeProbeCause([{ level: "error", message: text }])).toBe(expected);
  });
});
describe("actual supported route and provider contracts", () => {
  it("opens the wizard on the company onboarding route and files its first agent as general", () => {
    expect(resolveRouteOnboardingOptions({ pathname: "/WEB/onboarding", companyPrefix: "WEB", companies: [{ id: companyId, issuePrefix: "WEB" }] })).not.toBeNull();
    expect(DEFAULT_AGENT_ROLE).toBe(proof().agent.role);
  });
  it("keeps public OpenRouter catalog ID and native model normalization consistent", () => {
    const routing = proof().accounts.connections[0]!.routing!;
    expect(isAiRoutingCompatible(routing, "codex_local")).toBe(true);
    expect(aiRoutingModel(routing, "codex_local", NEW_COMPANY_MODEL)).toBe(NEW_COMPANY_MODEL);
    expect(createAiConnectionSchema.parse({ provider: "openrouter", method: "api_key", name: "My OpenRouter", ownership: "personal", allAgents: false, agentIds: [agentId], routing, apiKey: "synthetic-private-key" })).toMatchObject({ ownership: "personal", agentIds: [agentId], allAgents: false });
  });
});

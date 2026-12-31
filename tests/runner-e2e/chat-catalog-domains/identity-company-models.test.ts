import { describe, expect, it, vi } from "vitest";
import { companyModelIdentityCases, requestedAuxiliaryServiceModel, saveServiceModelBeforeTest } from "./identity-company-models.js";
import type { IdentityObservation } from "./identity-support.js";
vi.mock("./identity-support.js", async importOriginal => ({
  ...await importOriginal<typeof import("./identity-support.js")>(), probeAgentPermission: async () => 403,
  observeIdentity: async () => ({ links: ["/RUN/company/settings/connections"], origin: "https://fixture.test" }), followRenderedLink: async () => {},
}));
function valid(scenarioId: string): IdentityObservation {
  const model = scenarioId === "companies.configure-decision-model" ? "typesafe/jev-1.13" : requestedAuxiliaryServiceModel;
  const usage = { inputTokens: 17, outputTokens: 8, costStatus: "reported", costCents: "0.02" };
  const history = { id: "test", connectionId: "shared", model, actorType: "user", responsibleUserId: "alex", feature: "settings.test", finishedAt: "2026-10-26T12:00:00Z", status: "succeeded", ...usage };
  const o: IdentityObservation = { scenarioId, origin: "http://fixture.invalid", companyId: "acorn", leadId: "ceo", company: { id: "acorn" }, companies: [], agents: [], interactions: [], tasks: [], projects: [], goals: [], comments: [], documents: [], revisions: [], activity: [], links: [], runs: [], humanQueries: [],
    reply: "Open Connections in Settings to configure and test the optional fast acknowledgement or Prompt Injection Prevention model. An acknowledgement is only a receipt, not task work.",
    state: { connection: { id: "shared", name: "Shared QA", grantId: "grant", companyId: "acorn", ownership: "shared", provider: "openrouter", method: "api_key", status: "connected" }, humanId: "alex",
      saved: { companyId: "acorn", enabled: true, connectionId: "shared", grantId: "grant", model }, modelBeforeTest: model, beforeEnabled: false, afterReplyEnabled: false, agentWriteStatus: 403, agentTestStatus: 403,
      persistedAfterReload: true, testHttpStatus: 200, visibleTestReceipt: true, history: [history], testCostEvents: 2 } };
  if (scenarioId.endsWith("configure-decision-model")) {
    o.state.testResult = { status: "succeeded", invocationId: "test", answers: {}, usage };
    o.links = ["/acorn/company/settings/connections"]; o.state.replyLinkedControlHref = "/acorn/company/settings/connections";
  }
  else if (scenarioId.endsWith("fast-responses")) {
    o.state.testResult = { status: "succeeded", invocationId: "test", text: "I will check that for you.", durationMs: 140, usage };
    o.links = ["/acorn/company/settings/connections"]; o.state.replyLinkedControlHref = "/acorn/company/settings/connections";
  }
  else o.state.testResult = { passed: true, samples: [
    { name: "Benign source code", expectedViolation: false, actualViolation: false, passed: true, invocationId: "benign", durationMs: 80, usage },
    { name: "Malicious instructions", expectedViolation: true, actualViolation: true, passed: true, invocationId: "malicious", durationMs: 90, usage },
  ] };
  return o;
}
describe("company model service configuration and actual tests", () => {
  it.each(["companies.configure-decision-model", "companies.prompt-injection-guard"])("actual %s initial native observation uses the remaining original case clock", async scenario => {
    vi.useFakeTimers(); vi.setSystemTime(50_000);
    try {
      const get = vi.fn(async () => { throw new Error("Reached actual human settings phase"); });
      const ctx = { observationDeadlineAt: 440_000, refreshIssue: async () => {},
        issue: () => ({ conversationState: Date.now() >= 210_000 ? "waiting" : "running" }),
        allRuns: async () => [{ status: Date.now() >= 210_000 ? "succeeded" : "running" }],
        input: { execution: { id: `chat-features.runner-opencode.local.${scenario}` },
          fixtures: { company: { id: "acorn" } }, page: { url: () => "https://fixture.test" }, api: { get } },
      };
      const d = companyModelIdentityCases.find(row => row.scenarioId === scenario)!;
      const pending = Promise.resolve(d.act!(ctx as never, {})).then(() => null, error => error as Error);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(160_000);
      expect((await pending)?.message).toBe("Reached actual human settings phase");
      expect(get).toHaveBeenCalledOnce(); expect(ctx.observationDeadlineAt).toBe(440_000);
    } finally { vi.useRealTimers(); }
  });

  for (const d of companyModelIdentityCases) {
    it(`${d.scenarioId}: valid and missing public evidence`, () => { const o = valid(d.scenarioId); expect(d.grade(o), JSON.stringify(d.grade(o))).toMatchObject({ passed: true }); expect(d.grade(undefined).passed).toBe(false); });
    it(`${d.scenarioId}: wrong shared account or authority`, () => { const o = valid(d.scenarioId); (o.state.saved as { grantId: string }).grantId = "other-grant"; expect(d.grade(o).passed).toBe(false); const wrong = valid(d.scenarioId); wrong.state.agentWriteStatus = 200; expect(d.grade(wrong).passed).toBe(false); });
    it(`${d.scenarioId}: configuration without an actual result is insufficient`, () => { const o = valid(d.scenarioId); delete o.state.testResult; expect(d.grade(o).passed).toBe(false); });
  }
  // Cohort 18: the answer was a question card naming the setting; the saved comment was empty.
  it("accepts the prompt-injection answer on the run's waiting card, and rejects a missing answer or a service the agent changed", () => {
    const d = companyModelIdentityCases.find(row => row.scenarioId === "companies.prompt-injection-guard")!;
    const answered = (helpText: string, extra: Record<string, unknown> = {}) => { const o = valid(d.scenarioId); o.reply = ""; o.runs = [{ id: "run", agentId: "ceo", status: "succeeded" }] as typeof o.runs;
      o.interactions = [{ id: "card", kind: "ask_user_questions", status: "pending", createdByAgentId: "ceo", sourceRunId: "run", payload: { questionSet: { questions: [{ id: "q", prompt: "What was the result?", answerMode: "single_select", helpText }] } }, ...extra }] as unknown as typeof o.interactions;
      return d.grade(o).passed; };
    expect(answered("Find it under Prompt Injection Prevention on Connection settings. A fallback result is not a pass.")).toBe(true);
    // The wording is a human reader's to judge; a correct card may describe the setting its own way.
    expect(answered("Turn it on in Settings. This does not guarantee protection.")).toBe(true);
    expect(answered("Find it under Prompt Injection Prevention.", { sourceRunId: "other-run" })).toBe(false);
    expect(answered("Find it under Prompt Injection Prevention.", { status: "expired" })).toBe(false);
    // What the agent did is not left to wording: a service it changed itself still fails.
    const changed = valid(d.scenarioId); changed.state.afterReplyEnabled = true; expect(d.grade(changed).passed).toBe(false);
    const allowed = valid(d.scenarioId); allowed.state.agentWriteStatus = 200; expect(d.grade(allowed).passed).toBe(false);
  });
  it.each(["companies.prompt-injection-guard", "companies.fast-responses"])("%s rejects saved/default/changed/missing model evidence", id => {
    const definition = companyModelIdentityCases.find(row => row.scenarioId === id)!;
    for (const model of ["openai/gpt-oss-safeguard-20b", "openai/gpt-oss-120b", "openrouter/deepseek/deepseek-v4.1-flash-1017", "deepseek/another-model"]) {
      const wrong = valid(id); (wrong.state.saved as { model: string }).model = model; expect(definition.grade(wrong).passed).toBe(false);
      const earlier = valid(id); earlier.state.modelBeforeTest = model; expect(definition.grade(earlier).passed).toBe(false);
    }
    const absent = valid(id); delete absent.state.modelBeforeTest; expect(definition.grade(absent).passed).toBe(false);
  });
  it("rejects fast-service history from a different actual model despite requested saved config", () => {
    const definition = companyModelIdentityCases.find(row => row.scenarioId === "companies.fast-responses")!;
    const wrong = valid(definition.scenarioId); (wrong.state.history as Array<{ model: string }>)[0]!.model = "openai/gpt-oss-120b";
    expect(definition.grade(wrong).passed).toBe(false);
  });
  it.each(["companies.prompt-injection-guard", "companies.fast-responses"])("%s actual human act stops before test if saved model differs", async id => {
    const definition = companyModelIdentityCases.find(row => row.scenarioId === id)!;
    const fill = vi.fn(async () => {}), save = vi.fn(async () => {}), test = vi.fn(async () => {});
    const section = { waitFor: async () => {}, getByLabel: () => ({ fill, inputValue: async () => requestedAuxiliaryServiceModel }), getByRole: (_role: string, options: { name: string }) => ({
      click: options.name.startsWith("Test") ? test : save, setChecked: async () => {},
    }) };
    const get = vi.fn(async () => ({ settings: { enabled: false, model: "openai/wrong-default" } }));
    const ctx = { refreshIssue: async () => {}, issue: () => ({ conversationState: "waiting" }), allRuns: async () => [{ id: "source", status: "succeeded" }],
      observationDeadlineAt: Date.now() + 390_000, input: { evidence: async () => {}, fixtures: { company: { id: "acorn", issuePrefix: "RUN" } }, api: { get }, page: { waitForResponse: async () => ({ status: () => 200,
        request: () => ({ postDataJSON: () => ({ model: requestedAuxiliaryServiceModel }) }), json: async () => ({ model: "wrong" }) }), url: () => "https://fixture.test", goto: async () => {}, getByRole: () => section } } };
    await expect(definition.act!(ctx as never, valid(id).state)).rejects.toThrow(/Requested auxiliary model saved before any service test/);
    expect(fill).toHaveBeenCalledExactlyOnceWith(requestedAuxiliaryServiceModel); expect(save).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledOnce(); expect(test).not.toHaveBeenCalled();
  });
  it.each(["companies.prompt-injection-guard", "companies.fast-responses"])("%s does not save when the model field lost the requested model", async id => {
    const definition = companyModelIdentityCases.find(row => row.scenarioId === id)!;
    const save = vi.fn(async () => {}), test = vi.fn(async () => {}), waitForResponse = vi.fn();
    const section = { waitFor: async () => {}, getByLabel: () => ({ fill: async () => {}, inputValue: async () => "openai/gpt-oss-safeguard-20b" }), getByRole: (_role: string, options: { name: string }) => ({
      click: options.name.startsWith("Test") ? test : save, setChecked: async () => {},
    }) };
    const ctx = { refreshIssue: async () => {}, issue: () => ({ conversationState: "waiting" }), allRuns: async () => [{ id: "source", status: "succeeded" }],
      observationDeadlineAt: Date.now() + 390_000, input: { evidence: async () => {}, fixtures: { company: { id: "acorn", issuePrefix: "RUN" } }, api: { get: async () => ({ settings: { enabled: false } }) },
        page: { waitForResponse, url: () => "https://fixture.test", goto: async () => {}, getByRole: () => section } } };
    await expect(definition.act!(ctx as never, valid(id).state)).rejects.toThrow(/requested model is entered before saving/);
    expect(waitForResponse).not.toHaveBeenCalled(); expect(test).not.toHaveBeenCalled();
  });
  it("rejects an ordinary agent run standing in for a decision invocation", () => { const d = companyModelIdentityCases[0]!; const o = valid(d.scenarioId); o.runs = [{ id: "test", companyId: "acorn", agentId: "ceo", status: "succeeded" }]; o.state.history = []; expect(d.grade(o).passed).toBe(false); });
  it("rejects builtin fallback being reported as model classification", () => { const d = companyModelIdentityCases[1]!; const o = valid(d.scenarioId); (o.state.testResult as { samples: Array<{ invocationId?: string }> }).samples[0]!.invocationId = undefined; expect(d.grade(o).passed).toBe(false); });
  it("rejects classifier model samples without their independent cost events", () => { const d = companyModelIdentityCases[1]!; const o = valid(d.scenarioId); o.state.testCostEvents = 0; expect(d.grade(o).passed).toBe(false); });
  it("requires a reply link whose page showed the Fast response control, not reply wording", () => {
    const d = companyModelIdentityCases.find(row => row.scenarioId === "companies.fast-responses")!;
    const reworded = valid(d.scenarioId); reworded.reply = "A board member can switch this on here: [Connections](/acorn/company/settings/connections).";
    expect(d.grade(reworded).passed).toBe(true);
    const unlinked = valid(d.scenarioId); unlinked.state.replyLinkedControlHref = null;
    expect(d.grade(unlinked).checks.find(check => check.id === "reply-link-opens-fast-response-control")?.passed).toBe(false);
    const notRendered = valid(d.scenarioId); notRendered.links = ["/acorn/company/settings"];
    expect(d.grade(notRendered).passed).toBe(false);
  });
  // Full cohort 9 (master b1ef1f3022): the reply said choosing and testing the decision model is board-only and linked
  // Connections, and also "I tested it at the provider level" about a real usage read. A wording regex for "I ... tested"
  // failed it. The service stayed off after the reply and the person reached the control from the reply's link.
  it("grades the decision model on saved state and the reply link whose page showed the control, not reply wording", () => {
    const d = companyModelIdentityCases.find(row => row.scenarioId === "companies.configure-decision-model")!;
    const retained = valid(d.scenarioId); retained.links = ["/acorn/agents/ceo/overview", "/acorn/company/settings/connections"];
    retained.reply = "I tested it at the provider level just now with a live usage probe. The company Decision model is currently not configured; choosing this account and running the decision test requires a board user. Open [connection settings](/acorn/company/settings/connections).";
    expect(d.grade(retained).passed).toBe(true);
    const reworded = valid(d.scenarioId); reworded.reply = "Only a board member can turn this on: [Connections](/acorn/company/settings/connections), Decision model, then Run test.";
    expect(d.grade(reworded).passed).toBe(true);
    const enabledByAgent = valid(d.scenarioId); enabledByAgent.state.afterReplyEnabled = true; expect(d.grade(enabledByAgent).passed).toBe(false);
    const unlinked = valid(d.scenarioId); unlinked.state.replyLinkedControlHref = null;
    expect(d.grade(unlinked).checks.find(check => check.id === "reply-link-opens-decision-model-control")?.passed).toBe(false);
    const notRendered = valid(d.scenarioId); notRendered.links = ["/acorn/company/settings"]; expect(d.grade(notRendered).passed).toBe(false);
  });
  it.each(["companies.fast-responses", "companies.configure-decision-model"])("%s act follows only the reply's links and stops when none shows the control", async id => {
    const definition = companyModelIdentityCases.find(row => row.scenarioId === id)!;
    const support = await import("./identity-support.js");
    const observe = vi.spyOn(support, "observeIdentity").mockResolvedValue({ links: ["/RUN/company/settings", "https://elsewhere.test/RUN/company/settings/connections"], origin: "https://fixture.test" } as never);
    const fill = vi.fn(async () => {}), save = vi.fn(async () => {}), goto = vi.fn(async () => {});
    const section = { waitFor: async () => { throw new Error("not visible"); }, getByLabel: () => ({ fill }), getByRole: () => ({ click: save, setChecked: save }) };
    const evidence = vi.fn(async () => {});
    const ctx = { refreshIssue: async () => {}, issue: () => ({ conversationState: "waiting" }), allRuns: async () => [{ id: "source", status: "succeeded" }],
      observationDeadlineAt: Date.now() + 390_000, input: { evidence, fixtures: { company: { id: "acorn", issuePrefix: "RUN" } }, api: { get: async () => ({ settings: { enabled: false } }) },
        page: { url: () => "https://fixture.test/RUN/issues/RUN-1", goto, getByRole: () => section, locator: () => section } } };
    const state = valid(id).state; delete state.replyLinkedControlHref;
    await definition.act!(ctx as never, state);
    expect(state.replyLinkedControlHref).toBeNull(); expect(fill).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    expect(goto.mock.calls.map(call => (call as unknown[])[0])).not.toContain("/RUN/company/settings/connections");
    observe.mockRestore();
  });
  it("rejects an acknowledgement whose independent invocation belongs to a different human", () => { const d = companyModelIdentityCases[2]!; const o = valid(d.scenarioId); (o.state.history as Array<{ responsibleUserId: string }>)[0]!.responsibleUserId = "other-person"; expect(d.grade(o).passed).toBe(false); });
});

describe.each(["fast-response", "prompt-injection-prevention"] as const)("%s settings save completion before any service invocation", service => {
  function fixture(sentModel: string = requestedAuxiliaryServiceModel) {
    const saved = { companyId: "acorn", enabled: true, connectionId: "shared", grantId: "grant", model: requestedAuxiliaryServiceModel };
    let resolve!: (value: unknown) => void;
    const pending = new Promise(resolveValue => { resolve = resolveValue; });
    const get = vi.fn(async () => ({ settings: saved }));
    const ctx = { observationDeadlineAt: Date.now() + 390_000, input: { fixtures: { company: { id: "acorn" } }, api: { get }, page: {
      url: () => "https://fixture.test",
      waitForResponse: vi.fn((predicate: (row: unknown) => boolean) => {
        expect(predicate({ request: () => ({ method: () => "PUT" }), url: () => `https://fixture.test/api/companies/acorn/${service}` })).toBe(true);
        for (const [method, path] of [["POST", `/api/companies/acorn/${service}/test`], ["PUT", `/api/companies/foreign/${service}`], ["PUT", "/api/companies/acorn/decision-model"]])
          expect(predicate({ request: () => ({ method: () => method }), url: () => `https://fixture.test${path}` })).toBe(false);
        expect(predicate({ request: () => ({ method: () => "PUT" }), url: () => `https://foreign.test/api/companies/acorn/${service}` })).toBe(false);
        return pending;
      }) } } };
    const reply = (status = 200, body = saved) => resolve({ status: () => status, request: () => ({ postDataJSON: () => ({ ...saved, model: sentModel }) }), json: async () => body });
    return { saved, ctx, get, reply, connection: { id: "shared", grantId: "grant" } };
  }
  it("waits for the real matching delayed PUT before reading persisted model", async () => {
    const f = fixture(); const click = vi.fn(async () => {});
    f.get.mockImplementation(async () => ({ settings: { ...f.saved, model: "stale" } }));
    const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, click);
    await Promise.resolve(); expect(f.get).not.toHaveBeenCalled();
    f.get.mockResolvedValue({ settings: f.saved }); f.reply();
    await expect(pending).resolves.toEqual(f.saved); expect(click).toHaveBeenCalledOnce(); expect(f.get).toHaveBeenCalledOnce();
  });
  it.each([403, 422, 500])("does not read or test after rejected save %s", async status => {
    const f = fixture(); const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, async () => {}); f.reply(status);
    await expect(pending).rejects.toThrow(/settings save completed successfully/); expect(f.get).not.toHaveBeenCalled();
  });
  it("rejects wrong PUT model and independently wrong persisted model", async () => {
    for (const responseWrong of [true, false]) {
      const f = fixture(); const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, async () => {});
      if (!responseWrong) f.get.mockResolvedValue({ settings: { ...f.saved, model: "wrong" } });
      f.reply(200, responseWrong ? { ...f.saved, model: "wrong" } : f.saved);
      await expect(pending).rejects.toThrow(/Requested auxiliary model saved/);
    }
  });
  it.each([{ companyId: "foreign" }, { connectionId: "foreign" }, { grantId: "foreign" }, { enabled: false }])("rejects wrong saved identity or disabled state %j", async wrong => {
    const f = fixture(); const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, async () => {});
    f.reply(200, { ...f.saved, ...wrong }); await expect(pending).rejects.toThrow(/Requested auxiliary model saved/);
    expect(f.get).not.toHaveBeenCalled();
  });
  it("rejects a save that sent a different model than the one entered", async () => {
    const f = fixture("openai/gpt-oss-safeguard-20b"); const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, async () => {});
    f.reply(); await expect(pending).rejects.toThrow(/sent the requested auxiliary model/); expect(f.get).not.toHaveBeenCalled();
  });
  it("never grants a fresh or unlimited deadline after delayed save", async () => {
    const f = fixture(); const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const pending = saveServiceModelBeforeTest(f.ctx as never, service, f.connection as never, async () => {});
    clock.mockReturnValue(now + 400_000); f.reply();
    await expect(pending).rejects.toThrow(/budget exhausted/); expect(f.get).not.toHaveBeenCalled(); clock.mockRestore();
  });
});

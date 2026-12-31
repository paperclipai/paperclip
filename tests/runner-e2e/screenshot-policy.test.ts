import { expect, it } from "vitest";
import { isConferenceRoomOffBoundaryScreenshotRoute, isPublicRunnerScreenshotRoute } from "./screenshot-policy.js";
const target = { scenarioId: "agent-chat.chat-disabled", origin: "http://127.0.0.1:3100", companyId: "owned-company", agentCompanyId: "owned-company",
  issuePrefix: "RUN", agentId: "morgan", authenticatedPersonId: "real-fixture-person" };
it("permits only the exact independently owned landing of an old Conference Room link without manufacturing a task", () => {
  for (const path of ["/RUN/chats", "/RUN/chats/morgan"]) expect(isConferenceRoomOffBoundaryScreenshotRoute(`${target.origin}${path}`, target)).toBe(true);
  expect(isPublicRunnerScreenshotRoute(`${target.origin}/RUN/chats/morgan`, { chatAgentId: "morgan", issuePrefix: "RUN", issueId: undefined, issueIdentifier: undefined })).toBe(false);
});
it("rejects wrong boundary, person, company, agent, prefix, port, host, query and foreign paths", () => {
  for (const wrong of [{ scenarioId: "agent-chat.reopen-conversation" }, { authenticatedPersonId: "local-board" }, { authenticatedPersonId: "" },
    { agentCompanyId: "foreign" }, { companyId: "" }, { agentId: "" }, { issuePrefix: "FOREIGN" }])
    expect(isConferenceRoomOffBoundaryScreenshotRoute(`${target.origin}/RUN/chats`, { ...target, ...wrong })).toBe(false);
  for (const wrong of ["http://127.0.0.1:3200/RUN/chats", "https://example.test/RUN/chats", `${target.origin}/OTHER/chats`,
    `${target.origin}/RUN/chats?private=1`, `${target.origin}/RUN/chats#private`, `${target.origin}/RUN/agents/morgan`, `${target.origin}/RUN/board-chat`, `${target.origin}/RUN/chats/morgan/more`])
    expect(isConferenceRoomOffBoundaryScreenshotRoute(wrong, target)).toBe(false);
});

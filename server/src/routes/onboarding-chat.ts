import { Router, type RequestHandler } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden, notFound } from "../errors.js";
import { agentService } from "../services/agents.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { ensureOnboardingChat, prepareOnboardingGreeting } from "../services/onboarding-chat.js";
import { followUpWorkLookup, interviewFollowupSchema } from "../services/work-interview-followup.js";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess } from "./authz.js";

export function onboardingChatRoutes(db: Db) {
  const router = Router();
  const handle = (greeting: boolean): RequestHandler => async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Board user access required");
    if (!(await instanceSettingsService(db).getExperimental()).enableAgentChat) throw notFound("Agent Chat is disabled");
    const resolved = await agentService(db).resolveByReference(companyId, req.params.agentRef as string);
    if (!resolved.agent || resolved.ambiguous) throw notFound("Agent not found");
    const agent = resolved.agent;
    const userId = req.actor.userId;
    if (!greeting) {
      res.json(await ensureOnboardingChat(db, { companyId, agentId: agent.id, agentName: agent.name, userId }));
      return;
    }
    const issue = await issueService(db).getConversation(companyId, agent.id, userId);
    if (!issue) throw notFound("Conversation not found");
    res.json(await prepareOnboardingGreeting(db, issue.id, agent.name));
  };
  router.post("/companies/:companyId/chats/:agentRef/onboarding", handle(false));
  router.post("/companies/:companyId/chats/:agentRef/onboarding/greeting", handle(true));
  router.post("/companies/:companyId/chats/:issueId/work-lookup", validate(interviewFollowupSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const { agentId, runId, onBehalfOfUserId } = req.actor;
    if (req.actor.type !== "agent" || req.actor.source !== "agent_jwt" || !agentId || !runId) throw forbidden("A private chat agent run is required");
    res.json(await followUpWorkLookup(db, { companyId, issueId: req.params.issueId as string, agentId, runId, onBehalfOfUserId }, req.body));
  });
  return router;
}

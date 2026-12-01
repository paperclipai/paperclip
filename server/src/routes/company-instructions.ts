import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { logActivity } from "../services/index.js";
import {
  ADHD_MODE_RULES,
  COMPANY_INSTRUCTIONS_MAX_CHARS,
  composeCompanyInstructionsLayer,
  readCompanyInstructions,
  updateCompanyInstructions,
  type CompanyInstructions,
} from "../services/company-instructions.js";
import {
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
} from "../vendor/paperclip-runner/index.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

function view(settings: CompanyInstructions) {
  return {
    ...settings,
    maxChars: COMPANY_INSTRUCTIONS_MAX_CHARS,
    adhdRules: [...ADHD_MODE_RULES],
    // What a run actually receives ahead of the agent's own instructions.
    layer: composeCompanyInstructionsLayer(settings),
    systemPrompt: { revision: PAPERCLIP_EXECUTION_PROMPT_REVISION, text: PAPERCLIP_EXECUTION_PROMPT },
  };
}

export function companyInstructionsRoutes(db: Db) {
  const router = Router();

  router.get("/companies/:companyId/instructions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(view(await readCompanyInstructions(companyId)));
  });

  // Board only: an agent never edits the text that every agent reads.
  router.put("/companies/:companyId/instructions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req, ["instructions", "/<prefix>/company/settings/instructions"]);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.instructions !== undefined && typeof body.instructions !== "string") throw badRequest("instructions must be a string");
    if (body.adhdMode !== undefined && typeof body.adhdMode !== "boolean") throw badRequest("adhdMode must be a boolean");
    if (typeof body.instructions === "string" && body.instructions.length > COMPANY_INSTRUCTIONS_MAX_CHARS) {
      throw badRequest(`Company instructions are limited to ${COMPANY_INSTRUCTIONS_MAX_CHARS} characters`);
    }
    const userId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const { previous, next } = await updateCompanyInstructions(companyId, {
      instructions: body.instructions as string | undefined,
      adhdMode: body.adhdMode as boolean | undefined,
    }, userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.instructions_updated",
      entityType: "company",
      entityId: companyId,
      details: {
        instructionsChanged: previous.instructions !== next.instructions,
        previousLength: previous.instructions.length,
        length: next.instructions.length,
        previousAdhdMode: previous.adhdMode,
        adhdMode: next.adhdMode,
      },
    });
    res.json(view(next));
  });

  return router;
}

import type { Db } from "@paperclipai/db";
import { questionSetToAskUserQuestionsPayload, type AskUserQuestionsAnswer } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { persistActivity } from "./activity-log.js";
import { instanceSettingsService } from "./instance-settings.js";
import { responsibilityService } from "./responsibilities.js";
import { responsibilityAreaService } from "./responsibility-areas.js";
import { responsibilitiesDisabledError } from "./responsibilities-disabled.js";

const titleLimit = 200;

export function dashboardInterviewPayload(area?: string | null, responsibility?: string | null) {
  if (!area?.trim() || !responsibility?.trim() || area.length > titleLimit || responsibility.length > titleLimit) {
    throw unprocessable("Provide an area and a responsibility title, each up to 200 characters");
  }
  return questionSetToAskUserQuestionsPayload({
    schema: "paperclip.question_set.v1", title: "Review your dashboard suggestion",
    description: "Edit the suggestion or skip saving it. Either way, we can keep working on your first task.",
    submitLabel: "Continue",
    questions: [
      { id: "area", prompt: "Area", answerMode: "text", initialText: area.trim(), required: false, textValidation: { maxLength: titleLimit } },
      { id: "responsibility", prompt: "Responsibility", answerMode: "text", initialText: responsibility.trim(), required: false, textValidation: { maxLength: titleLimit } },
      { id: "dashboard_save", prompt: "Add this to your dashboard?", answerMode: "single_select", required: true,
        options: [{ id: "save", label: "Save to my dashboard" }, { id: "skip", label: "Skip for now" }] },
    ],
  });
}

// The caller owns the private-chat answer transaction. A failed write rolls
// back both dashboard records and the answer, so the person can retry or skip.
export async function saveInterviewDashboard(db: Db, companyId: string, userId: string, agentId: string, answers: AskUserQuestionsAnswer[]) {
  const choice = answers.find(answer => answer.questionId === "dashboard_save")?.optionIds;
  if (choice?.length === 1 && choice[0] === "skip") return;
  if (choice?.length !== 1 || choice[0] !== "save") throw unprocessable("Choose whether to save this suggestion");
  if (!(await instanceSettingsService(db).getExperimental()).enableResponsibilities) throw responsibilitiesDisabledError();
  const field = (id: string) => answers.find(answer => answer.questionId === id)?.otherText?.trim();
  const areaTitle = field("area");
  const title = field("responsibility");
  if (!title || !areaTitle || title.length > titleLimit || areaTitle.length > titleLimit) {
    throw unprocessable("Enter an area and responsibility before saving, or choose Skip for now");
  }
  const actor = { type: "board" as const, userId, viaAgentId: agentId };
  const area = await responsibilityAreaService(db).create(companyId, userId, { title: areaTitle, source: "onboarding" }, actor);
  const svc = responsibilityService(db);
  const result = await svc.create(companyId, { title, areaId: area.area.id, source: "onboarding" }, actor, userId, { reuseLiveTitle: true });
  const existing = result.responsibility;
  const changed = !result.created && (existing.areaId !== area.area.id || existing.status !== "active");
  if (changed) await svc.update(existing, { areaId: area.area.id, status: "active" }, actor);
  if (area.created) await persistActivity(db, { companyId, actorType: "user", actorId: userId,
    action: "responsibility_area.created", entityType: "responsibility_area", entityId: area.area.id });
  if (result.created || changed) await persistActivity(db, { companyId, actorType: "user", actorId: userId,
    action: result.created ? "responsibility.created" : "responsibility.updated", entityType: "responsibility", entityId: existing.id });
}

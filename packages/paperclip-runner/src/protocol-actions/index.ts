import { getWorkspaceAction } from "./get-workspace.js";
import { listWorkspacesAction } from "./list-workspaces.js";
import { selectWorkspaceAction } from "./select-workspace.js";
import { prepareRepositoryAction } from "./prepare-repository.js";
import { setTaskMonitorAction } from "./set-task-monitor.js";
import { cancelTaskTimerAction, listTaskTimersAction, scheduleTimerAction } from "./task-timers.js";
import { setTaskTitleAction } from "./set-task-title.js";
import { sendChatMessageAction } from "./send-chat-message.js";
import { submitComplaintAction, submitSuggestionAction } from "./submit-agent-commentary.js";
import { readAgentInstructionsAction } from "./read-agent-instructions.js";
import { updateAgentInstructionsAction } from "./update-agent-instructions.js";
import { getAgentInstructionHistoryAction } from "./get-agent-instruction-history.js";
import { restoreAgentInstructionsAction } from "./restore-agent-instructions.js";
import { reassignTaskAction } from "./reassign-task.js";
import { createSkillAction } from "./create-skill.js";
import { updateSkillAction } from "./update-skill.js";
import { createProjectAction } from "./create-project.js";
import { listProjectRepositoriesAction } from "./list-project-repositories.js";
import { updateRoutineAction } from "./update-routine.js";
import { searchRoutineTemplatesAction } from "./search-routine-templates.js";
import { getRoutineTemplateAction } from "./get-routine-template.js";
import { recommendRoutineTemplateAction } from "./recommend-routine-template.js";
import { createRoutineTemplateAction } from "./create-routine-template.js";
import { updateSkillDetailsAction } from "./update-skill-details.js";
import {
  createAreaAction, createCoordinatedTasksAction, createResponsibilityAction, deleteAreaAction, deleteResponsibilityAction,
  fileUnderResponsibilityAction, findResponsibilitiesForAction, getResponsibilityAction, inspectWorkFrontierAction,
  listResponsibilitiesAction, removeFromResponsibilityAction, setRecordRequirementsAction,
  updateAreaAction, updateResponsibilityAction, upsertRequirementAction,
} from "./responsibilities.js";
import {
  attachRecordFileAction, createRecordDatabaseAction, getRecordAction, getRecordDatabaseAction,
  listRecordDatabasesAction, queryRecordsAction, updateRecordAction,
  updateRecordDatabaseAction, upsertRecordAction,
} from "./records.js";
import { searchApiAction } from "./search-api.js";
import { callApiAction } from "./call-api.js";
import { administerCompanyAction } from "./administer-company.js";
import { answerStatusQuestionAction } from "./answer-status-question.js";
import { blockTaskAction } from "./block-task.js";
import { commentOnApprovalAction } from "./comment-on-approval.js";
import { controlWorkspaceServiceAction } from "./control-workspace-service.js";
import { createTaskAction } from "./create-task.js";
import { decideApprovalAction } from "./decide-approval.js";
import { exportCompanyAction } from "./export-company.js";
import { finishTaskAction } from "./finish-task.js";
import { genericApiRequestAction } from "./generic-api-request.js";
import { getAgentAction } from "./get-agent.js";
import { getApprovalAction } from "./get-approval.js";
import { getApprovalContextAction } from "./get-approval-context.js";
import { getTaskContextAction } from "./get-task-context.js";
import { getTaskHistoryAction } from "./get-task-history.js";
import { getWorkspaceRuntimeAction } from "./get-workspace-runtime.js";
import { inspectOperationResultAction } from "./inspect-operation-result.js";
import { listAgentsAction } from "./list-agents.js";
import { hireAgentAction } from "./hire-agent.js";
import { listApprovalsAction } from "./list-approvals.js";
import { listCompanySkillsAction } from "./list-company-skills.js";
import { listDocumentRevisionsAction } from "./list-document-revisions.js";
import { listDocumentsAction } from "./list-documents.js";
import { listGoalsAction } from "./list-goals.js";
import { listProjectsAction } from "./list-projects.js";
import { listRoutinesAction } from "./list-routines.js";
import { listSecretMetadataAction } from "./list-secret-metadata.js";
import { manageRoutineAction } from "./manage-routine.js";
import { readDocumentAction } from "./read-document.js";
import { readSecretValueAction } from "./read-secret-value.js";
import { registerDeliverableAction } from "./register-deliverable.js";
import { reportProgressAction } from "./report-progress.js";
import { requestApprovalAction } from "./request-approval.js";
import { requestHumanInputAction } from "./request-human-input.js";
import { requestReviewAction } from "./request-review.js";
import { scheduleWakeAction } from "./schedule-wake.js";
import { searchTasksAction } from "./search-tasks.js";
import { setDependenciesAction } from "./set-dependencies.js";
import { syncCompanySkillsAction } from "./sync-company-skills.js";
import { writeDocumentAction } from "./write-document.js";
import { deepFreezeProtocolAction } from "./freeze.js";

export const PAPERCLIP_PROTOCOL_ACTIONS = deepFreezeProtocolAction([
  getWorkspaceAction,
  listWorkspacesAction,
  selectWorkspaceAction,
  prepareRepositoryAction,

  setTaskTitleAction,
  sendChatMessageAction,
  setTaskMonitorAction,
  scheduleTimerAction,
  listTaskTimersAction,
  cancelTaskTimerAction,
  submitComplaintAction,
  submitSuggestionAction,
  readAgentInstructionsAction,
  updateAgentInstructionsAction,
  getAgentInstructionHistoryAction,
  restoreAgentInstructionsAction,

  createSkillAction,
  updateSkillAction,
  createProjectAction,
  listProjectRepositoriesAction,
  listResponsibilitiesAction,
  getResponsibilityAction,
  findResponsibilitiesForAction,
  createAreaAction,
  updateAreaAction,
  deleteAreaAction,
  createResponsibilityAction,
  updateResponsibilityAction,
  deleteResponsibilityAction,
  fileUnderResponsibilityAction,
  removeFromResponsibilityAction,
  updateRoutineAction,
  searchRoutineTemplatesAction,
  getRoutineTemplateAction,
  recommendRoutineTemplateAction,
  createRoutineTemplateAction,
  updateSkillDetailsAction,
  listRecordDatabasesAction,
  getRecordDatabaseAction,
  createRecordDatabaseAction,
  updateRecordDatabaseAction,
  queryRecordsAction,
  getRecordAction,
  upsertRecordAction,
  updateRecordAction,
  attachRecordFileAction,
  upsertRequirementAction,
  setRecordRequirementsAction,
  inspectWorkFrontierAction,
  createCoordinatedTasksAction,
  searchApiAction,
  callApiAction,
  administerCompanyAction,
  answerStatusQuestionAction,
  blockTaskAction,
  commentOnApprovalAction,
  controlWorkspaceServiceAction,
  createTaskAction,
  decideApprovalAction,
  exportCompanyAction,
  finishTaskAction,
  genericApiRequestAction,
  getAgentAction,
  getApprovalAction,
  getApprovalContextAction,
  getTaskContextAction,
  getTaskHistoryAction,
  getWorkspaceRuntimeAction,
  inspectOperationResultAction,
  listAgentsAction,
  hireAgentAction,
  listApprovalsAction,
  listCompanySkillsAction,
  listDocumentRevisionsAction,
  listDocumentsAction,
  listGoalsAction,
  listProjectsAction,
  listRoutinesAction,
  listSecretMetadataAction,
  manageRoutineAction,
  readDocumentAction,
  readSecretValueAction,
  registerDeliverableAction,
  reportProgressAction,
  requestApprovalAction,
  requestHumanInputAction,
  requestReviewAction,
  scheduleWakeAction,
  searchTasksAction,
  setDependenciesAction,
  reassignTaskAction,
  syncCompanySkillsAction,
  writeDocumentAction,
] as const);

export function paperclipProtocolAction(operationId: string) {
  return PAPERCLIP_PROTOCOL_ACTIONS.find((action) => action.id === operationId);
}

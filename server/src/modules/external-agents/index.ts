import type { RequestHandler, Router } from "express";
import type { Db } from "@paperclipai/db";
import { dotPrincipalControlBodyParser, dotPrincipalControlRoutes, isDotPrincipalControlPost } from "./cloud-principal-http.js";

export {
  EXTERNAL_CHAT_RETRY_CHANGED, externalChatPreparationProof, externalChatRetryIsCurrent, externalChatPreparationStop, externalChatRetryOwnerId,
  isExternalChatPreparationFailure, requiresExternalRetryFence,
} from "./chat-preparation-retry.js";
export { museExternalAgents, withMuseQuestionGuidance } from "./muse.js";
export {
  requestMusePickup, musePickupEligibility, authorizeSelectedClaim, selectedRunMatchesAgent, type SelectedQueuedRun,
} from "./muse-foreground.js";
export { museOfferGuidance, museOfferStateSql, type MuseOfferState } from "./muse-offer-delivery.js";
export { expiredAcceptedAssignmentSql, expiredPickupProvider, unacceptedExpirySql } from "./pickup-expiry.js";
export {
  excludeWaitingMuseRuns, isReturningMuseReceiver, museDetectorCheckOverdue, museProbablyAsleep, museDispatchMustWait, museQueueWaitsByAgent, type MuseQueueWait,
  MUSE_CONTACT_PERSISTENCE_LAG_MS, notifyWaitingMuseRuns, canWaitForMuseDispatch, museSignalConditions,
} from "./muse-dispatch.js";
export {
  withExternalAdmissionGuard,
  fenceCancelledDuetRun,
  withExternalExecutionAdmission,
  assertNoExternalOverlap,
  externalOverlapSubqueriesSql,
  extractSingleSqlRow,
  resolveExternalOverlapCheck,
  type ExternalAdmissionTransaction,
} from "./admission.js";

export { dotRunnerBroker, createDotRunnerMcpTools, isDotBindingUnavailableReason, noPendingDotAcceptance, type DotBindingUnavailableReason } from "./dot.js";
export { connectionActivity } from "./connection-activity.js";
export { collectedDuetRuns, duetPickupStatesForRuns, duetPickupWindow, uncollectedDuetRunSql, type DuetPickupState } from "./duet-pickup.js";
export { canResumeDuetReset, duetResetCommandSql, duetResetMetadata, lockDuetReset, queuedDuetResets } from "./duet-reset.js";
export { assertDuetQuestion, duetDirectReadySql, withDuetQuestionGuidance } from "./duet.js";
export { dotDirectReadySql } from "./dot-direct-readiness.js";
export { readDotCallbackWork } from "./dot-callback-work.js";
export { assignmentStopFieldsSql, assignmentStopRequested, isTerminalOrStoppingNativePhase } from "./dot-assignment-fencing.js";
export { hasAcknowledgedExternalReplyDecline } from "./grok-chat-decline.js";

export { notifyExternalAgentSettlement, observeMuseBindingSettlement, pendingMuseTerminalBindings, type ExternalAgentSettlementScope } from "./muse-terminal-settlement.js";

export { idleExternalAgentHistoryChecks } from "./idle-history-proof.js";

export { idleExternalAgentIncomingWorkQuery } from "./idle-incoming-proof.js";

export function createDotPrincipalHttp(
  oauth: Parameters<typeof dotPrincipalControlRoutes>[0],
  options: { db?: Db } = {},
): {
  bodyParser: RequestHandler;
  matchesPost: (request: { method: string; path: string }) => boolean;
  router: Router;
} {
  return {
    bodyParser: dotPrincipalControlBodyParser(),
    matchesPost: isDotPrincipalControlPost,
    router: dotPrincipalControlRoutes(oauth, options),
  };
}

export { notifyMuseContactVerification, pendingMuseContactVerifications, parseMuseVerificationHint, type MuseVerificationScope } from "./muse-verification-work.js";

import { api, detachInflightGet } from "./client";
import type {
  MuseInvitation, MuseInvitationInput, MuseConnection, MusePairing, MusePairingInput, MuseFreshSetupReview,
  MusePickupEligibility, MusePickupInput, MusePickupReceipt,
  MuseVerifyInput, MuseVerifyResult, MuseRevokeInput, MuseDetectorCleanupAttestationInput, MuseAttestStopInput, MuseReconcileReadsInput,
} from "@paperclipai/shared";

const path = (companyId: string, agentId: string) => `/companies/${companyId}/agents/${agentId}/muse-binding`;
function accountScopedRead<T>(path: string, signal?: AbortSignal) {
  // Query keys carry the operator. Path-only GET coalescing must not join a
  // request issued under the previous account; React Query handles same-key reads.
  detachInflightGet(path);
  return api.get<T>(path, { signal, cache: "no-store" });
}
export const museInvitationsApi = {
  resume: (companyId: string, signal?: AbortSignal) => accountScopedRead<MuseInvitation | null>(`/companies/${companyId}/muse-invitations`, signal),
  create: (companyId: string, input: MuseInvitationInput) => api.post<MuseInvitation>(`/companies/${companyId}/muse-invitations`, input),
  connection: (companyId: string, agentId: string, signal?: AbortSignal) => accountScopedRead<MuseConnection>(path(companyId, agentId), signal),
  checkFreshSetup: (companyId: string, agentId: string, signal: AbortSignal) =>
    api.get<MuseConnection>(path(companyId, agentId), { fresh: true, cache: "no-store", signal }),
  pairFresh: (review: MuseFreshSetupReview, signal: AbortSignal) =>
    api.post<MusePairing>(path(review.companyId, review.agentId), { freshSetup: review, confirm: true }, { signal }),
  pickupEligibility: (companyId: string, agentId: string, issueId: string, runId: string, signal?: AbortSignal) =>
    accountScopedRead<MusePickupEligibility>(path(companyId, agentId) + "/pickup?" + new URLSearchParams({ issueId, runId }), signal),
  requestPickup: (companyId: string, agentId: string, input: MusePickupInput, signal: AbortSignal) =>
    api.post<MusePickupReceipt>(path(companyId, agentId) + "/pickup", input, { signal }),
  pair: (companyId: string, agentId: string, input: MusePairingInput) => api.post<MusePairing>(path(companyId, agentId), input),
  verify: (companyId: string, agentId: string, input: MuseVerifyInput) => api.post<MuseVerifyResult>(path(companyId, agentId) + "/verify", input),
  revoke: (companyId: string, agentId: string, input: MuseRevokeInput) => api.post<void>(path(companyId, agentId) + "/revoke", input),
  attestDetectorCleanup: (companyId: string, agentId: string, input: MuseDetectorCleanupAttestationInput) => api.post<void>(path(companyId, agentId) + "/attest-detector-cleanup", input),
  attestStop: (companyId: string, agentId: string, input: MuseAttestStopInput) => api.post<void>(path(companyId, agentId) + "/attest-stop", input),
  reconcileReads: (companyId: string, agentId: string, input: MuseReconcileReadsInput) => api.post<void>(path(companyId, agentId) + "/reconcile-reads", input),
};

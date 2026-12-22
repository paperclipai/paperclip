import { grokBotApi } from "@/api/grokBot";
import type { GrokBinding, GrokRoutineState } from "@paperclipai/shared";
import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";

type Verification = { bindingId: string; revision: number; requestId: string; previousVerifiedAt: string | null };
type Exchange = NonNullable<GrokRoutineState["lastExchange"]>;
const isTerminal = (status: Exchange["status"] | undefined) =>
  status === "acknowledged" || status === "rejected" || status === "cancelled";

export function useGrokRoutineVerification(companyId: string | undefined, agentId: string | undefined,
  binding: GrokBinding | null | undefined, refresh: () => Promise<unknown>) {
  const request = useRef<Verification | null>(null);
  const mutation = useMutation({
    mutationFn: ({ bindingId, requestId }: Verification) => grokBotApi.verify(companyId!, agentId!, bindingId, requestId),
    onSuccess: refresh,
    gcTime: 0,
  });
  const routine = binding?.routine;
  const matchesBinding = (attempt: Verification | undefined | null) =>
    !!attempt && attempt.bindingId === binding?.id && attempt.revision === routine?.revision;
  const response = matchesBinding(mutation.variables) ? mutation.data : undefined;
  const receipt = response?.lastExchange?.kind === "verify" ? response.lastExchange : null;
  const latestExchange = routine?.lastExchange;
  // A successful reply can be followed by ordinary assignment activity before
  // the next read. The verified timestamp still advances when that happens.
  const previousVerifiedAt = mutation.variables?.previousVerifiedAt;
  const verifiedSinceSubmission = !!response && [routine?.verifiedAt, response.verifiedAt].some(at =>
    !!at && (!previousVerifiedAt || Date.parse(at) > Date.parse(previousVerifiedAt))
      && (!receipt?.sentAt || Date.parse(at) >= Date.parse(receipt.sentAt)));
  const settled = isTerminal(receipt?.status) || !!receipt && latestExchange?.id === receipt.id && isTerminal(latestExchange.status)
    || verifiedSinceSubmission;
  const awaitingVerification = !!receipt && !settled;

  function verify() {
    if (!companyId || !agentId || !binding?.connected || !routine || mutation.isPending || awaitingVerification) return;
    // Keep an unresolved request's ID across client failures. A response or
    // acknowledgement tied to this attempt permits another explicit check.
    const currentRequestSettled = settled && request.current?.requestId === mutation.variables?.requestId;
    if (!request.current || !matchesBinding(request.current) || currentRequestSettled) {
      request.current = { bindingId: binding.id, revision: routine.revision, requestId: crypto.randomUUID(), previousVerifiedAt: routine.verifiedAt };
    }
    mutation.mutate(request.current);
  }

  return { verify, busy: mutation.isPending, error: mutation.error, awaitingVerification,
    reset: () => { request.current = null; mutation.reset(); } };
}

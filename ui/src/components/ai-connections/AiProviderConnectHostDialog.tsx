import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, RotateCcw, Sparkles } from "lucide-react";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { queryKeys } from "@/lib/queryKeys";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { AiProviderSetup } from "./AiProviderSetup";

export const AI_PROVIDER_CONNECT_EVENT = "paperclip:connect-ai-provider" as const;

export type ConnectableAiBinding = Exclude<AiConnectionBinding, { mode: "responsible_user" }>;

export interface ConnectAiProviderCompletionResult {
  title?: string;
  description?: string;
}

export interface ConnectAiProviderEventDetail {
  companyId: string;
  title?: string;
  description?: string;
  submitLabel?: string;
  agentIds?: string[];
  onConnected?: (
    binding: ConnectableAiBinding,
  ) =>
    | Promise<ConnectAiProviderCompletionResult | void>
    | ConnectAiProviderCompletionResult
    | void;
  onClose?: () => void;
}

type DialogPhase = "connect" | "applying" | "done" | "error";

/**
 * Generic app-shell host dialog that lets any host surface or plugin UI slot
 * open Paperclip's native AI provider setup flow via a DOM CustomEvent
 * (`paperclip:connect-ai-provider`) without embedding provider-specific logic
 * in Core.
 */
export function AiProviderConnectHostDialog() {
  const queryClient = useQueryClient();
  const [requestState, setRequestState] = useState<{
    id: number;
    detail: ConnectAiProviderEventDetail;
  } | null>(null);
  const [phase, setPhase] = useState<DialogPhase>("connect");
  const [completion, setCompletion] = useState<ConnectAiProviderCompletionResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastBinding, setLastBinding] = useState<ConnectableAiBinding | null>(null);
  const requestIdRef = useRef(0);
  const phaseRef = useRef<DialogPhase>(phase);
  phaseRef.current = phase;
  const activeRequestRef = useRef<ConnectAiProviderEventDetail | null>(null);
  activeRequestRef.current = requestState?.detail ?? null;

  useEffect(() => {
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<ConnectAiProviderEventDetail | undefined>).detail;
      if (!detail || typeof detail.companyId !== "string" || !detail.companyId.trim()) {
        return;
      }
      if (phaseRef.current === "applying") {
        return;
      }
      const previous = activeRequestRef.current;
      const nextId = ++requestIdRef.current;
      activeRequestRef.current = detail;
      setRequestState({ id: nextId, detail });
      setPhase("connect");
      setCompletion(null);
      setErrorMessage(null);
      setLastBinding(null);
      previous?.onClose?.();
    };
    window.addEventListener(AI_PROVIDER_CONNECT_EVENT, handleOpen);
    return () => {
      window.removeEventListener(AI_PROVIDER_CONNECT_EVENT, handleOpen);
    };
  }, []);

  if (!requestState) return null;
  const request = requestState.detail;

  const closeDialog = () => {
    const activeRequest = requestState.detail;
    requestIdRef.current += 1;
    setRequestState(null);
    setPhase("connect");
    setCompletion(null);
    setErrorMessage(null);
    setLastBinding(null);
    activeRequest.onClose?.();
  };

  const runOnConnected = async (
    expectedRequestId: number,
    activeRequest: ConnectAiProviderEventDetail,
    binding: ConnectableAiBinding,
  ) => {
    if (requestIdRef.current !== expectedRequestId) return;
    const companyId = activeRequest.companyId;
    setLastBinding(binding);
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });

    if (!activeRequest.onConnected) {
      closeDialog();
      return;
    }

    setPhase("applying");
    setErrorMessage(null);
    try {
      const result = await activeRequest.onConnected(binding);
      if (requestIdRef.current !== expectedRequestId) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
      if (result && (result.title || result.description)) {
        setCompletion(result);
        setPhase("done");
      } else {
        closeDialog();
      }
    } catch (err) {
      if (requestIdRef.current !== expectedRequestId) return;
      const described = describeError(err);
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : described.body || described.title,
      );
      setPhase("error");
    }
  };

  const title = request.title?.trim() || "Connect a model provider";
  const description = request.description?.trim();

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && phase !== "applying") {
          closeDialog();
        }
      }}
    >
      <DialogContent
        className={cn("max-h-(--sz-85dvh) overflow-y-auto p-6 sm:max-w-xl", ANALYTICS_MASK_CLASS)}
        showCloseButton={phase !== "applying"}
        onEscapeKeyDown={(event) => {
          if (phase === "applying") event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (phase === "applying") event.preventDefault();
        }}
      >
        {phase === "connect" && (
          <>
            <DialogHeader className="space-y-2 text-left">
              <div className="flex items-center gap-2">
                <div className="flex size-8 items-center justify-center rounded-lg border border-border bg-muted/60 text-foreground">
                  <Sparkles className="size-4" aria-hidden="true" />
                </div>
                <DialogTitle className="text-lg font-semibold tracking-tight">
                  {title}
                </DialogTitle>
              </div>
              {description && (
                <DialogDescription className="text-sm leading-relaxed text-muted-foreground">
                  {description}
                </DialogDescription>
              )}
            </DialogHeader>
            <div className="pt-2">
              <AiProviderSetup
                key={requestState.id}
                companyId={request.companyId}
                initialAgentIds={request.agentIds}
                providerGrid
                hideCancel
                hideProviderHeading
                submitLabel={request.submitLabel}
                onCancel={closeDialog}
                onComplete={(binding) => {
                  void runOnConnected(requestState.id, request, binding);
                }}
              />
            </div>
          </>
        )}

        {phase === "applying" && (
          <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
            <Loader2 className="size-7 animate-spin text-muted-foreground" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-base font-medium text-foreground">Updating your agents…</p>
              <p className="text-sm text-muted-foreground">
                Switching your agents onto the newly connected model provider.
              </p>
            </div>
          </div>
        )}

        {phase === "done" && (
          <div className="space-y-5 py-2">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/60 text-foreground">
                <CheckCircle2 className="size-4" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-foreground">
                  {completion?.title || "Model provider connected"}
                </h2>
                {completion?.description && (
                  <p className="text-sm text-muted-foreground">{completion.description}</p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <Button type="button" onClick={closeDialog}>
                Done
              </Button>
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="space-y-5 py-2">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                Could not finish updating agents
              </h2>
              <p className="text-sm text-muted-foreground">
                {errorMessage || "Something went wrong while applying your new model provider."}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeDialog}>
                Close
              </Button>
              {lastBinding && (
                <Button
                  type="button"
                  onClick={() => {
                    void runOnConnected(requestState.id, request, lastBinding);
                  }}
                >
                  <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
                  Try again
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

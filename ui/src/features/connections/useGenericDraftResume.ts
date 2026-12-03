import { useCallback, useMemo, useRef } from "react";
import type { ConnectionGrantKind, ToolConnection } from "@paperclipai/shared";
import {
  resolveGenericDraftResumeId,
  type GenericDraftResumeState,
} from "@/pages/apps/generic-mcp-connect";

export interface GenericDraftContext {
  linkUrl: string;
  companyId: string | null;
  grantKind: ConnectionGrantKind;
  subjectAgentId: string | null;
}

export interface GenericDraftResumeController {
  remember: (connectionId: string | null | undefined, context: GenericDraftContext) => void;
  clear: (connectionId?: string) => void;
  resolve: (
    input: GenericDraftContext & {
      resumeConnectionId: string | null;
      reconnectConnectionId: string | null;
    },
  ) => string | null;
}

export function grantKindFromConnection(
  connection: Pick<ToolConnection, "credentialPolicy">,
): ConnectionGrantKind {
  if (connection.credentialPolicy === "per_user") return "user";
  if (connection.credentialPolicy === "per_agent") return "agent";
  return "organization";
}

/**
 * Tracks a generic MCP draft created on an earlier attempt so retrying after
 * an OAuth registration rejection reuses that draft instead of creating a
 * duplicate numbered connection, while starting a fresh draft if the URL,
 * company, or credential ownership changes.
 */
export function useGenericDraftResume(options: {
  reconnectConnectionId: string | null;
}): GenericDraftResumeController {
  const savedDraftRef = useRef<GenericDraftResumeState | null>(null);
  const { reconnectConnectionId } = options;

  const remember = useCallback(
    (connectionId: string | null | undefined, context: GenericDraftContext) => {
      const trimmedUrl = context.linkUrl.trim();
      if (!connectionId || reconnectConnectionId || !context.companyId || !trimmedUrl) return;
      savedDraftRef.current = {
        connectionId,
        linkUrl: trimmedUrl,
        companyId: context.companyId,
        grantKind: context.grantKind,
        subjectAgentId: context.grantKind === "agent" ? context.subjectAgentId : null,
      };
    },
    [reconnectConnectionId],
  );

  const clear = useCallback((connectionId?: string) => {
    if (!connectionId || savedDraftRef.current?.connectionId === connectionId) {
      savedDraftRef.current = null;
    }
  }, []);

  const resolve = useCallback(
    (
      input: GenericDraftContext & {
        resumeConnectionId: string | null;
        reconnectConnectionId: string | null;
      },
    ) =>
      resolveGenericDraftResumeId({
        resumeConnectionId: input.resumeConnectionId,
        reconnectConnectionId: input.reconnectConnectionId,
        savedDraft: savedDraftRef.current,
        linkUrl: input.linkUrl,
        companyId: input.companyId,
        grantKind: input.grantKind,
        subjectAgentId: input.subjectAgentId,
      }),
    [],
  );

  return useMemo(
    () => ({ remember, clear, resolve }),
    [remember, clear, resolve],
  );
}

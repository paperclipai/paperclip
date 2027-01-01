import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/core";
import { useConnectivityStore } from "@/lib/connectivity";
import type { DocumentEditorMode } from "../review/types";
import {
  documentLiveSocket,
  LiveDocumentSession,
  NOT_LIVE,
  type DocumentLiveSnapshot,
  type LiveContentHost,
  type LiveDocumentBinding,
} from "./live-document-session";

const subscribeToNothing = () => () => undefined;

export function useLiveDocument({ session, binding, editor, host, mode }: {
  session: LiveDocumentSession | null;
  binding: LiveDocumentBinding | undefined;
  editor: Editor | null;
  host: LiveContentHost | null;
  mode: DocumentEditorMode;
}): DocumentLiveSnapshot {
  const isSuggesting = mode === "suggesting";
  const latestIsSuggesting = useRef(isSuggesting);
  latestIsSuggesting.current = isSuggesting;
  useLayoutEffect(() => () => {
    if (latestIsSuggesting.current !== isSuggesting) session?.unbind();
  }, [isSuggesting, session]);
  useEffect(() => {
    if (!session || !binding || !editor || !host) return;
    session.setOwner(binding.attach(session));
    if (isSuggesting) session.observe(editor);
    else session.bind(host, mode === "viewing" ? "viewing" : "editing");
    return () => {
      session.unbind();
      binding.attach(null);
      session.setOwner(null);
    };
  }, [binding, editor, host, isSuggesting, session]);
  useEffect(() => {
    if (session && mode !== "suggesting") session.setMode(mode);
  }, [mode, session]);
  return useSyncExternalStore(session?.subscribe ?? subscribeToNothing, () => session?.getSnapshot() ?? NOT_LIVE);
}

export function useLiveSession(binding: LiveDocumentBinding | undefined): LiveDocumentSession | null {
  const { companyId, documentId, openSocket } = binding ?? {};
  const connectivity = useConnectivityStore();
  const session = useMemo(
    () => (companyId && documentId
      ? new LiveDocumentSession(
        openSocket ?? documentLiveSocket(companyId, documentId),
        () => connectivity.getSnapshot().status === "online",
      )
      : null),
    [companyId, connectivity, documentId, openSocket],
  );
  useEffect(() => session ? connectivity.onRecover(() => session.retry()) : undefined, [connectivity, session]);
  return session;
}

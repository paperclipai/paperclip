import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isUuidLike, type IssueDocument } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import { useDraftOwner } from "@/hooks/useDraftOwner";
import { bindAccount } from "@/lib/account-scope";
import { clearDraft, loadStructuredDraft, saveStructuredDraft } from "@/lib/composer-draft";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";

type AttachmentDraft = { title: string; body: string; backupId?: string };

function matchesBackup(stored: AttachmentDraft | null, submitted: AttachmentDraft) {
  return stored !== null && stored.backupId === submitted.backupId &&
    stored.title === submitted.title && stored.body === submitted.body;
}

interface Props {
  companyId: string;
  issueId: string;
  attachmentId: string;
  onOpenDocument: (document: IssueDocument) => void;
}

export function TaskAttachmentAuthoring(props: Props) {
  const owner = useDraftOwner();
  if (!owner || owner === "signed-out" || owner === "detached") {
    return <TaskAttachmentPanel issueId={props.issueId} attachmentId={props.attachmentId} />;
  }
  const scope = JSON.stringify([owner, props.companyId, props.issueId, props.attachmentId]);
  return <AccountAttachmentAuthoring key={scope} scope={scope} owner={owner} {...props} />;
}

function AccountAttachmentAuthoring({ companyId, issueId, attachmentId, owner, scope, onOpenDocument }: Props & { owner: string; scope: string }) {
  const queryClient = useQueryClient();
  const storageKey = `paperclip:attachment-draft:v1:${scope}`;
  const tabKey = `paperclip:attachment-draft-tab:v1:${scope}`;
  const retainedDraft = useRef<{ key: string; value: AttachmentDraft } | null>(null);
  const rememberTabDraft = (value: AttachmentDraft) => {
    retainedDraft.current = { key: tabKey, value };
    saveStructuredDraft(tabKey, value);
  };
  const key = `attachment-${attachmentId}`;
  const [draft, setDraft] = useState<AttachmentDraft | null>(null);
  const [comparison, setComparison] = useState<IssueDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const openDocumentRef = useRef(onOpenDocument);
  openDocumentRef.current = onOpenDocument;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const verify = async () => {
    const account = bindAccount(queryClient);
    const session = await authApi.getSession();
    const actual = session?.user?.id ?? session?.session?.userId;
    if (actual !== owner) void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
    if (actual !== owner || !account.isCurrentAccount()) throw new Error("Could not verify the current session.");
  };

  const authorize = async () => {
    const access = await accessApi.getCurrentBoardAccess({ fresh: true, cache: "no-store" });
    const membership = access.memberships?.find((entry) => entry.companyId === companyId);
    const canEdit = access.source === "local_implicit" || access.isInstanceAdmin ||
      (membership?.status === "active" && membership.membershipRole !== "viewer");
    if (!canEdit) throw new Error("You do not have permission to edit this attachment.");
    await verify();
  };

  const isSourceDocument = (document: IssueDocument) =>
    document.sourceAttachmentId === attachmentId && document.key === key && document.issueId === issueId &&
    document.companyId === companyId && document.format === "markdown" &&
    isUuidLike(document.id) && isUuidLike(document.latestRevisionId);

  const readDocument = async () => {
    try {
      const document = await issuesApi.getDocument(issueId, key, { fresh: true, cache: "no-store" });
      if (isSourceDocument(document)) return document;
      throw new Error("A different document already uses this key.");
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) return null;
      throw failure;
    }
  };

  const run = async (action: (isCurrent: () => boolean) => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    const account = bindAccount(queryClient);
    const isCurrent = () => mounted.current && account.isCurrentAccount();
    setBusy(true);
    setError(null);
    try {
      await authorize();
      if (isCurrent()) await action(isCurrent);
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : "Could not open the attachment for editing.");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const open = (title: string, body: string) => run(async (isCurrent) => {
    const document = await readDocument();
    await verify();
    if (!isCurrent()) return;
    const stored = (retainedDraft.current?.key === tabKey ? retainedDraft.current.value : null) ??
      loadStructuredDraft<AttachmentDraft | null>(tabKey, null) ??
      loadStructuredDraft<AttachmentDraft | null>(storageKey, null);
    if (document && !stored) {
      openDocumentRef.current(document);
      return;
    }
    setComparison(document);
    setDraft(stored ?? { title, body, backupId: createUuid() });
  });

  const save = () => run(async (isCurrent) => {
    if (!draft) return;
    if (!loadStructuredDraft<AttachmentDraft | null>(storageKey, null)) saveStructuredDraft(storageKey, draft);
    const submitted = draft;
    rememberTabDraft(submitted);
    let creationReturned = false;
    try {
      const document = await issuesApi.createAttachmentDocument(issueId, key, {
        format: "markdown",
        title: draft.title.trim().slice(0, 200) || null,
        body: draft.body,
        sourceAttachmentId: attachmentId,
        baseRevisionId: null,
      });
      creationReturned = true;
      await verify();
      if (!isCurrent()) return;
      if (!isSourceDocument(document) || document.latestRevisionNumber !== 1) throw new Error();
      if (matchesBackup(loadStructuredDraft<AttachmentDraft | null>(storageKey, null), submitted)) {
        clearDraft(storageKey);
      }
      if (matchesBackup(loadStructuredDraft<AttachmentDraft | null>(tabKey, null), submitted)) {
        clearDraft(tabKey);
      }
      if (retainedDraft.current?.key === tabKey && matchesBackup(retainedDraft.current.value, submitted)) {
        retainedDraft.current = null;
      }
      openDocumentRef.current(document);
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
        setError("You do not have permission to save this attachment. The draft was kept.");
        return;
      }
      if (!creationReturned && failure instanceof ApiError) {
        setError(`The draft was kept. ${failure.message}`);
        if (failure.status !== 409) return;
      } else {
        setError("Could not confirm the save. The draft was kept.");
      }
      const document = await readDocument().catch(() => null);
      if (!document) return;
      await verify();
      if (isCurrent()) setComparison(document);
    }
  });

  const openComparison = () => run(async (isCurrent) => {
    const document = await readDocument();
    await verify();
    if (isCurrent() && document?.id === comparison?.id && document) openDocumentRef.current(document);
  });

  return <TaskAttachmentPanel issueId={issueId} attachmentId={attachmentId} authoring={{
    owner,
    verify,
    open: (title, body) => { void open(title, body); },
    status: error ? <p role="status" className="px-3 py-2 text-sm text-destructive">{error}</p> : null,
    draft: draft ? <div className="space-y-2" aria-label="Attachment draft">
      <MarkdownEditor value={draft.body} readOnly={busy} onChange={(body) => {
        const next = { ...draft, body, backupId: createUuid() };
        rememberTabDraft(next);
        saveStructuredDraft(storageKey, next);
        setDraft(next);
      }} placeholder="Markdown body" />
      {error && <p role="status" className="text-sm text-destructive">{error}</p>}
      {comparison && <details className={ANALYTICS_WORK_CONTENT_CLASS}>
        <summary>View the saved version</summary>
        <pre className="whitespace-pre-wrap">{comparison.body}</pre>
        <Button type="button" variant="outline" onClick={() => void openComparison()}>Open saved document</Button>
      </details>}
      <div className="flex w-full items-center justify-between gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => {
          rememberTabDraft(draft);
          if (!loadStructuredDraft<AttachmentDraft | null>(storageKey, null)) saveStructuredDraft(storageKey, draft);
          setError(null);
          setDraft(null);
        }}>Return to preview</Button>
        <Button type="button" disabled={busy || !draft.body.trim()} onClick={() => void save()}>Save as task document</Button>
      </div>
    </div> : null,
  }} />;
}

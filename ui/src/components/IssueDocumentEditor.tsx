import { useCallback, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AcceptedDocumentSuggestion, IssueDocument } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { DocumentRevisionActorMaps } from "@/components/DocumentRevisionControls";
import type { MentionOption } from "@/components/LazyMarkdownEditor";
import {
  LazyDocumentEditor,
  type LazyDocumentEditorProps,
} from "@/components/document-editor/LazyDocumentEditor";
import { useOptionalCompany } from "@/context/CompanyContext";
import { useDocumentImageGallery } from "@/hooks/useDocumentImageGallery";
import { useIssueDocumentReview } from "@/hooks/useIssueDocumentReview";
import {
  buildCompanyUserProfileMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { getIssueDetailQueryOptions, ISSUE_DETAIL_STALE_TIME_MS } from "@/lib/issueDetailCache";
import { parseMentionChipHref } from "@/lib/mention-chips";
import { useLocation, useNavigate } from "@/lib/router";
import { safeNavigableUrl } from "@/lib/safe-url";
import {
  recordAgentsDirectoryQueryOptions,
  recordMembersDirectoryQueryOptions,
} from "@/pages/records/records-queries";

function mentionPath(href: string): string | null {
  const mention = parseMentionChipHref(href);
  if (!mention) return null;
  switch (mention.kind) {
    case "agent":
      return `/agents/${mention.agentId}`;
    case "project":
      return `/projects/${mention.projectId}`;
    case "issue":
      return `/issues/${mention.identifier}`;
    case "skill":
      return `/skills/${mention.skillId}`;
    case "routine":
      return `/routines/${mention.routineId}`;
    default:
      return "/company/settings/access";
  }
}

export interface IssueDocumentEditorProps
  extends Omit<LazyDocumentEditorProps, "review" | "openHref" | "openImage" | "headingHref" | "focusTarget" | "companyId" | "currentIssueId" | "taskPrefixes" | "mentions"> {
  issueId: string;
  document: IssueDocument;
  getDocument: () => IssueDocument;
  mentions?: MentionOption[];
  acceptSuggestions?: (suggestions: AcceptedDocumentSuggestion[], markdown: string) => Promise<boolean>;
  agentMap?: DocumentRevisionActorMaps["agentMap"];
  userProfileMap?: DocumentRevisionActorMaps["userProfileMap"];
  locationHash?: string;
  linkPathname?: string;
  currentIssueId?: string;
  isolateUrl?: boolean;
}

export function IssueDocumentEditor({
  issueId,
  document: currentDocument,
  getDocument,
  mentions,
  acceptSuggestions,
  agentMap,
  userProfileMap,
  locationHash,
  linkPathname,
  currentIssueId = issueId,
  isolateUrl = false,
  imageUploadHandler,
  ...editorProps
}: IssueDocumentEditorProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const company = useOptionalCompany();
  const { companyId, key: documentKey } = currentDocument;
  const { data: agents } = useQuery(recordAgentsDirectoryQueryOptions(companyId));
  const { data: members } = useQuery(recordMembersDirectoryQueryOptions(companyId));
  const { data: issue } = useQuery({
    ...getIssueDetailQueryOptions(queryClient, issueId),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const agentList = useMemo(() => agents ?? [], [agents]);
  const memberProfiles = useMemo(
    () => userProfileMap ?? buildCompanyUserProfileMap(members?.users),
    [members?.users, userProfileMap],
  );
  const mentionOptions = useMemo(
    () => mentions ?? buildMarkdownMentionOptions({ agents, members: members?.users }),
    [agents, members?.users, mentions],
  );
  const pathname = linkPathname ?? location.pathname;
  const review = useIssueDocumentReview({
    issueId,
    documentKey,
    title: documentDisplayTitle(currentDocument),
    getDocument,
    agents: agentList,
    agentMap,
    userProfileMap: memberProfiles,
    defaultAgentId: issue?.conversationAgentId ?? issue?.assigneeAgentId ?? null,
    linkPathname: pathname,
    acceptSuggestions,
  });

  const focusTarget = useMemo(() => {
    const target = parseDocumentAnnotationHash(locationHash ?? "");
    if (!target || target.documentKey !== documentKey || (!target.threadId && !target.heading)) return null;
    return { threadId: target.threadId, commentId: target.commentId, heading: target.heading ?? null };
  }, [documentKey, locationHash]);

  const openHref = useCallback((href: string) => {
    const path = mentionPath(href) ?? (href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/api/") ? href : null);
    if (path) {
      navigate(path);
      return;
    }
    const url = safeNavigableUrl(href);
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  }, [navigate]);

  const headingHref = useCallback(
    (heading: string) =>
      `${window.location.origin}${pathname}${buildDocumentAnnotationHash({ documentKey, threadId: null, commentId: null, heading })}`,
    [documentKey, pathname],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const hashRevisionId = parseDocumentAnnotationHash(location.hash)?.revisionId;
  const { gallery, openImage } = useDocumentImageGallery({
    containerRef,
    imageSelector: ".document-media img[src]",
    documentKey,
    revisionId: hashRevisionId === currentDocument.latestRevisionId ? hashRevisionId : undefined,
    documentIssueId: issueId === currentIssueId ? undefined : issueId,
    currentIssueId,
    isolateUrl,
  });

  const uploadTarget = useRef({ companyId, issueId });
  uploadTarget.current = { companyId, issueId };
  const uploadFile = useCallback(async (file: File) => {
    const attachment = await issuesApi.uploadAttachment(uploadTarget.current.companyId, uploadTarget.current.issueId, file, null, { issueLevel: true });
    return attachment.contentPath;
  }, []);

  const taskPrefixes = useMemo(() => company?.companies.map(({ issuePrefix }) => issuePrefix), [company?.companies]);

  return (
    <div ref={containerRef} className="contents">
      <LazyDocumentEditor
        {...editorProps}
        companyId={companyId}
        currentIssueId={issueId}
        mentions={mentionOptions}
        taskPrefixes={taskPrefixes}
        imageUploadHandler={imageUploadHandler ?? uploadFile}
        openHref={openHref}
        openImage={openImage}
        headingHref={headingHref}
        review={review}
        focusTarget={focusTarget}
      />
      {gallery}
    </div>
  );
}

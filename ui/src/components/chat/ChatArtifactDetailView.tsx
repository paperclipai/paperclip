import { useState } from "react";
import type { CompanyArtifact, IssueDocument } from "@paperclipai/shared";
import { ArrowUpRight, Download, ExternalLink, Maximize2 } from "lucide-react";
import { ArtifactFront, displayNameOf, sourceLabel, subjectFromCompanyArtifact, updatedLabel } from "@/components/artifacts/v1";
import { artifactDocumentKey, artifactExternalUrl, TextFilePreview } from "@/components/artifacts/ArtifactPreview";
import { ImageGalleryModal } from "@/components/ImageGalleryModal";
import { TaskDocumentPanel } from "@/components/task-side-panel/TaskDocumentPanel";
import { TextAttachmentPreview } from "@/components/task-side-panel/TaskAttachmentPanel";
import type { DocumentRevisionActorMaps } from "@/components/DocumentRevisionControls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useOptionalCompany } from "@/context/CompanyContext";
import { applyCompanyPrefix } from "@/lib/company-routes";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { isCsvFile } from "@/lib/csv-preview";
import { isHtmlPreview } from "@/lib/html-preview";
import { isMarkdownAttachment } from "@/lib/issue-attachments";
import { isPatchFile } from "@/lib/patch";
import { Link } from "@/lib/router";

export interface ChatArtifactDetailViewProps {
  companyId: string;
  artifact: CompanyArtifact;
  conversationIssueId?: string;
  agentMap?: DocumentRevisionActorMaps["agentMap"];
  userProfileMap?: DocumentRevisionActorMaps["userProfileMap"];
  /** Preloaded document for conversation-owned docs or Storybook fixtures. */
  initialDocument?: IssueDocument;
  /** Preloaded text content for Storybook fixtures / offline previews. */
  preloadedText?: string;
}

const LOCAL_ATTACHMENT_PATH = /^\/api\/attachments\/[a-zA-Z0-9-]+\/content$/;

function ArtifactMetaFooter({ artifact, name }: { artifact: CompanyArtifact; name: string }) {
  const updated = updatedLabel(artifact.updatedAt);
  const identifier = artifact.issue.identifier;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate font-medium text-foreground" title={name}>
          {name}
        </span>
        {identifier ? (
          <Link
            to={createIssueDetailPath(encodeURIComponent(identifier))}
            disableIssueQuicklook
            className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {sourceLabel(identifier)}
            <ArrowUpRight className="size-3" aria-hidden />
          </Link>
        ) : null}
        {updated ? <span>Updated {updated}</span> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {artifact.downloadPath ? (
          <Button asChild variant="outline" size="xs">
            <a href={artifact.downloadPath} download>
              <Download className="size-3.5" aria-hidden />
              Download
            </a>
          </Button>
        ) : null}
        {artifact.openPath ? (
          <Button asChild variant="ghost" size="xs">
            <a href={artifact.openPath} target="_blank" rel="noreferrer">
              <ExternalLink className="size-3.5" aria-hidden />
              Open
            </a>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Renders an artifact inline inside the chat right-panel Artifacts tab.
 * Documents always render directly via TaskDocumentPanel — never inside a
 * lightbox/gallery overlay. Media, text/code, PRs, previews, and files also
 * render cleanly in-tab with explicit download/external/full-screen actions.
 */
export function ChatArtifactDetailView({
  companyId,
  artifact,
  conversationIssueId,
  agentMap,
  userProfileMap,
  initialDocument,
  preloadedText,
}: ChatArtifactDetailViewProps) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const companyCtx = useOptionalCompany();
  const subject = subjectFromCompanyArtifact(artifact);
  const name = displayNameOf(subject);
  const documentKey = artifactDocumentKey(artifact);

  // 1. Versioned task/conversation documents — inline full-height document viewer
  if (documentKey) {
    const ownerCompanyPrefix =
      companyCtx?.companies.find((company) => company.id === companyId)?.issuePrefix ??
      companyCtx?.selectedCompany?.issuePrefix ??
      null;
    const docOwnerRef = artifact.issue.identifier || artifact.issue.id;
    const annotationLinkPathname = applyCompanyPrefix(
      createIssueDetailPath(encodeURIComponent(docOwnerRef)),
      ownerCompanyPrefix,
    );
    return (
      <div
        data-testid="chat-artifact-inline-document"
        className="min-h-0 flex-1 overflow-auto scrollbar-while-scrolling"
      >
        <div className="mx-auto w-full max-w-4xl px-5 py-4">
          <TaskDocumentPanel
            key={`${artifact.issue.id}:${documentKey}`}
            companyId={companyId}
            issueId={artifact.issue.id}
            documentKey={documentKey}
            currentIssueId={conversationIssueId ?? artifact.issue.id}
            initialDocument={initialDocument}
            agentMap={agentMap}
            userProfileMap={userProfileMap}
            isolateUrl
            annotationLinkPathname={annotationLinkPathname}
          />
        </div>
      </div>
    );
  }

  // 2. Text / Code / Markdown / CSV / HTML / Patch files
  if (
    artifact.mediaKind === "text" &&
    (preloadedText !== undefined || (artifact.contentPath && LOCAL_ATTACHMENT_PATH.test(artifact.contentPath)))
  ) {
    const contentType = artifact.contentType ?? "";
    const isHtml = isHtmlPreview(contentType, name);
    return (
      <div data-testid="chat-artifact-inline-text" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {preloadedText !== undefined ? (
          <TextAttachmentPreview
            title={name}
            text={preloadedText}
            markdown={isMarkdownAttachment({ contentType, originalFilename: name })}
            csv={isCsvFile(name, contentType)}
            html={isHtml}
            patch={isPatchFile(name, contentType)}
            downloadUrl={artifact.downloadPath ?? artifact.contentPath ?? "#"}
          />
        ) : (
          <TextFilePreview artifact={artifact} name={name} />
        )}
      </div>
    );
  }

  // 3. Images — inline centered viewer with optional opt-in full-screen
  if (artifact.mediaKind === "image" && artifact.contentPath) {
    return (
      <div data-testid="chat-artifact-inline-image" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/20 p-4">
          <img
            src={artifact.contentPath}
            alt={name}
            className="max-h-full max-w-full rounded-md border border-border/60 object-contain shadow-xs"
          />
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={() => setLightboxOpen(true)}
            aria-label={`View ${name} full screen`}
            className="absolute right-3 top-3 gap-1 shadow-xs"
          >
            <Maximize2 className="size-3" aria-hidden />
            Full screen
          </Button>
        </div>
        <ArtifactMetaFooter artifact={artifact} name={name} />
        {lightboxOpen ? (
          <ImageGalleryModal
            items={[
              {
                id: `${artifact.source}:${artifact.id}`,
                contentPath: artifact.contentPath,
                openPath: artifact.openPath ?? undefined,
                downloadPath: artifact.downloadPath ?? undefined,
                contentType: artifact.contentType ?? "image/*",
                originalFilename: name,
              },
            ]}
            initialIndex={0}
            open
            onOpenChange={setLightboxOpen}
            title={name}
          />
        ) : null}
      </div>
    );
  }

  // 4. Videos — inline video player
  if (artifact.mediaKind === "video" && artifact.contentPath) {
    return (
      <div data-testid="chat-artifact-inline-video" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/20 p-4">
          <video
            src={artifact.contentPath}
            controls
            playsInline
            preload="none"
            className="max-h-full max-w-full rounded-md border border-border/60 bg-black"
          />
        </div>
        <ArtifactMetaFooter artifact={artifact} name={name} />
      </div>
    );
  }

  // 5. Pull requests & Previews — inline summary card with external launch
  const externalUrl = artifactExternalUrl(artifact);
  if (artifact.mediaKind === "pull_request" || artifact.mediaKind === "preview") {
    const kindLabel = artifact.mediaKind === "pull_request" ? "Pull request" : "Preview";
    const statusLabel = artifact.status?.replaceAll("_", " ");
    return (
      <div
        data-testid="chat-artifact-inline-link"
        className="flex min-h-0 flex-1 flex-col overflow-auto scrollbar-while-scrolling p-5"
      >
        <div className="mx-auto flex w-full max-w-lg flex-col items-center gap-5 py-4 text-center">
          <div className="flex items-end justify-center" style={{ zoom: "var(--artifact-detail-art-zoom)" }}>
            <ArtifactFront subject={subject} />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Badge variant="secondary">{kindLabel}</Badge>
              {statusLabel ? <Badge variant="outline" className="capitalize">{statusLabel}</Badge> : null}
            </div>
            <h2 className="text-base font-semibold text-foreground">{artifact.title}</h2>
            {artifact.previewText ? (
              <p className="text-sm leading-relaxed text-muted-foreground">{artifact.previewText}</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {externalUrl ? (
              <Button asChild size="sm">
                <a href={externalUrl} target="_blank" rel="noreferrer">
                  <ExternalLink className="size-3.5" aria-hidden />
                  Open {kindLabel.toLowerCase()}
                </a>
              </Button>
            ) : null}
            {artifact.issue.identifier ? (
              <Button asChild variant="outline" size="sm">
                <Link to={createIssueDetailPath(encodeURIComponent(artifact.issue.identifier))} disableIssueQuicklook>
                  <ArrowUpRight className="size-3.5" aria-hidden />
                  {sourceLabel(artifact.issue.identifier)}
                </Link>
              </Button>
            ) : null}
          </div>
          {artifact.updatedAt ? (
            <p className="text-xs text-muted-foreground">Updated {updatedLabel(artifact.updatedAt)}</p>
          ) : null}
        </div>
      </div>
    );
  }

  // 6. Generic files (PDFs, archives, binaries, etc.)
  return (
    <div
      data-testid="chat-artifact-inline-file"
      className="flex min-h-0 flex-1 flex-col overflow-auto scrollbar-while-scrolling p-5"
    >
      <div className="mx-auto flex w-full max-w-lg flex-col items-center gap-5 py-4 text-center">
        <div className="flex items-end justify-center" style={{ zoom: "var(--artifact-detail-art-zoom)" }}>
          <ArtifactFront subject={subject} />
        </div>
        <div className="space-y-1.5">
          <h2 className="break-words text-base font-semibold text-foreground">{name}</h2>
          <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
            {artifact.contentType ? <span className="font-mono">{artifact.contentType}</span> : null}
            {artifact.updatedAt ? <span>Updated {updatedLabel(artifact.updatedAt)}</span> : null}
          </div>
          {artifact.previewText ? (
            <p className="pt-1 text-sm leading-relaxed text-muted-foreground">{artifact.previewText}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {artifact.downloadPath ? (
            <Button asChild size="sm">
              <a href={artifact.downloadPath} download>
                <Download className="size-3.5" aria-hidden />
                Download
              </a>
            </Button>
          ) : null}
          {artifact.openPath ? (
            <Button asChild variant="outline" size="sm">
              <a href={artifact.openPath} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" aria-hidden />
                Open file
              </a>
            </Button>
          ) : null}
          {artifact.issue.identifier ? (
            <Button asChild variant="ghost" size="sm">
              <Link to={createIssueDetailPath(encodeURIComponent(artifact.issue.identifier))} disableIssueQuicklook>
                <ArrowUpRight className="size-3.5" aria-hidden />
                {sourceLabel(artifact.issue.identifier)}
              </Link>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

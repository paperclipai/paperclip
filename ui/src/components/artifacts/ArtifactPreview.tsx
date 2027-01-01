import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CompanyArtifact } from "@paperclipai/shared";
import { ImageGalleryModal, type GalleryMediaItem } from "@/components/ImageGalleryModal";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { TaskDocumentPanel } from "@/components/task-side-panel/TaskDocumentPanel";
import { TextAttachmentPreview } from "@/components/task-side-panel/TaskAttachmentPanel";
import { displayNameOf, subjectFromCompanyArtifact } from "@/components/artifacts/v1";
import { isCsvFile } from "@/lib/csv-preview";
import { isHtmlPreview } from "@/lib/html-preview";
import { isMarkdownAttachment } from "@/lib/issue-attachments";
import { safeNavigableUrl } from "@/lib/safe-url";
import { isPatchFile } from "@/lib/patch";
import { HTML_PREVIEW_MAX_BYTES, loadAttachmentText, TEXT_PREVIEW_MAX_BYTES } from "@/lib/text-preview";

export type ArtifactPreviewKind = "media" | "text";

const LOCAL_ATTACHMENT = /^\/api\/attachments\/[a-zA-Z0-9-]+\/content$/;

export function artifactDocumentKey(artifact: CompanyArtifact): string | null {
  if (artifact.source !== "document") return null;
  const match = artifact.href.match(/#document-(.+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function artifactPreviewKind(artifact: CompanyArtifact): ArtifactPreviewKind | null {
  if ((artifact.mediaKind === "image" || artifact.mediaKind === "video") && artifact.contentPath) return "media";
  if (artifactDocumentKey(artifact)) return "text";
  if (artifact.mediaKind === "text" && artifact.contentPath && LOCAL_ATTACHMENT.test(artifact.contentPath)) return "text";
  return null;
}

export function artifactExternalUrl(artifact: CompanyArtifact): string | null {
  return artifact.mediaKind === "pull_request" || artifact.mediaKind === "preview" ? safeNavigableUrl(artifact.url) : null;
}

const artifactKey = (artifact: CompanyArtifact) => `${artifact.source}:${artifact.id}`;

export function TextFilePreview({ artifact, name }: { artifact: CompanyArtifact; name: string }) {
  const contentPath = artifact.contentPath ?? "";
  const contentType = artifact.contentType ?? "";
  const isHtml = isHtmlPreview(contentType, name);
  const maxBytes = isHtml ? HTML_PREVIEW_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES;
  const content = useQuery({
    queryKey: ["artifact-text-preview", artifact.source, artifact.id, artifact.updatedAt],
    queryFn: ({ signal }) => loadAttachmentText(contentPath, signal, { maxBytes }),
  });
  const view = useQueryView(content);
  if (view.kind === "error") {
    return <QueryErrorState className="m-6" error={content.error} action="preview this file" onRetry={view.retry} retrying={view.isFetching} />;
  }
  if (content.data === undefined) return <p className="p-6 text-sm text-muted-foreground" role="status">Loading file…</p>;
  return (
    <TextAttachmentPreview
      title={name}
      text={content.data}
      markdown={isMarkdownAttachment({ contentType, originalFilename: name })}
      csv={isCsvFile(name, contentType)}
      html={isHtml}
      patch={isPatchFile(name, contentType)}
      downloadUrl={artifact.downloadPath ?? `${contentPath}?download=1`}
    />
  );
}

function ArtifactTextPreview({ artifact, name }: { artifact: CompanyArtifact; name: string }) {
  const documentKey = artifactDocumentKey(artifact);
  return (
    <div
      data-gallery-content
      data-testid="artifact-text-preview"
      className="flex h-full w-full max-w-4xl flex-col overflow-hidden rounded-lg bg-background text-foreground shadow-2xl"
    >
      {documentKey ? (
        <div className="min-h-0 flex-1 overflow-auto px-8 py-6">
          <TaskDocumentPanel issueId={artifact.issue.id} documentKey={documentKey} />
        </div>
      ) : (
        <TextFilePreview artifact={artifact} name={name} />
      )}
    </div>
  );
}

interface PreviewState {
  items: CompanyArtifact[];
  index: number;
}

export function useArtifactPreview() {
  const [state, setState] = useState<PreviewState | null>(null);

  const open = useCallback((artifact: CompanyArtifact, siblings: CompanyArtifact[]) => {
    const items = siblings.filter((item) => artifactPreviewKind(item) !== null);
    const index = items.findIndex((item) => artifactKey(item) === artifactKey(artifact));
    setState(index < 0 ? { items: [artifact], index: 0 } : { items, index });
  }, []);

  const openTarget = useCallback(
    (artifact: CompanyArtifact, siblings: CompanyArtifact[]): { to?: string; onClick?: () => void } => {
      if (artifactPreviewKind(artifact)) return { onClick: () => open(artifact, siblings) };
      const external = artifactExternalUrl(artifact);
      return external ? { onClick: () => { window.open(external, "_blank", "noopener,noreferrer"); } } : { to: artifact.href };
    },
    [open],
  );

  const galleryItems = useMemo<GalleryMediaItem[]>(
    () =>
      (state?.items ?? []).map((artifact) => ({
        id: artifactKey(artifact),
        contentPath: artifact.contentPath ?? "",
        openPath: artifact.source === "document" ? artifact.href : artifact.openPath ?? undefined,
        downloadPath: artifact.downloadPath ?? undefined,
        contentType: artifact.contentType ?? "",
        originalFilename: displayNameOf(subjectFromCompanyArtifact(artifact)),
      })),
    [state],
  );

  const renderContent = useCallback(
    (item: GalleryMediaItem, index: number) => {
      const artifact = state?.items[index];
      if (!artifact || artifactPreviewKind(artifact) !== "text") return null;
      return <ArtifactTextPreview key={item.id} artifact={artifact} name={item.originalFilename ?? artifact.title} />;
    },
    [state],
  );

  const modal = state ? (
    <ImageGalleryModal
      items={galleryItems}
      initialIndex={state.index}
      open
      onOpenChange={(next) => {
        if (!next) setState(null);
      }}
      renderContent={renderContent}
      title="Artifact preview"
    />
  ) : null;

  return { open, openTarget, modal };
}

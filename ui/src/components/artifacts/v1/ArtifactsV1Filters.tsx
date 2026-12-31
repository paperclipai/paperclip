import type { ArtifactGroupBy, ArtifactKindFilter } from "@/api/artifacts";
import { TabFilters, type TabBarItem, type TabSize } from "@/components/TabBar";

/**
 * The Artifacts page's one row of views (mock node 2129:133457): Tasks —
 * one tile per task, the default — then every file flat, by type. Grouping
 * and the kind filter are still two URL parameters; a view maps onto both.
 */
export type ArtifactsV1View = "tasks" | Exclude<ArtifactKindFilter, never>;

export const ARTIFACTS_V1_VIEWS: TabBarItem<ArtifactsV1View>[] = [
  { value: "tasks", label: "Tasks" },
  { value: "all", label: "Everything" },
  { value: "pull_request", label: "Pull requests" },
  { value: "preview", label: "Previews" },
  { value: "image", label: "Images" },
  { value: "video", label: "Videos" },
  { value: "document", label: "Documents" },
  { value: "text", label: "Text" },
  { value: "file", label: "Files" },
  { value: "upload", label: "Uploads" },
];

/** Any grouping reads as the Tasks view; flat views are named by their kind. */
export const artifactsV1View = (groupBy: ArtifactGroupBy, kind: ArtifactKindFilter): ArtifactsV1View => (groupBy !== "none" ? "tasks" : kind);

export function ArtifactsV1Filters({
  view,
  onViewChange,
  size = "standard",
  className,
}: {
  view: ArtifactsV1View;
  onViewChange: (view: ArtifactsV1View) => void;
  size?: TabSize;
  className?: string;
}) {
  return (
    <TabFilters
      items={ARTIFACTS_V1_VIEWS}
      value={view}
      onValueChange={onViewChange}
      size={size}
      label="Show artifacts by task or by type"
      className={className}
    />
  );
}

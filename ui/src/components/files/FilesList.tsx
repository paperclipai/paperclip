import type { ReactNode, RefObject } from "react";
import {
  Download,
  ExternalLink,
  File,
  FileText,
  Film,
  Folder,
  Globe,
  ImageIcon,
  Layers,
  Search,
  Table2,
  type LucideIcon,
} from "lucide-react";
import type { ArtifactGroupBy, ArtifactKindFilter, CompanyArtifact, CompanyArtifactGroup } from "@/api/artifacts";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { filePreviewKind } from "./file-notes";

export const FILE_KIND_FILTERS: { value: ArtifactKindFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "document", label: "Documents" },
  { value: "image", label: "Images" },
  { value: "video", label: "Videos" },
  { value: "text", label: "Text" },
  { value: "file", label: "Other" },
];

type FileLike = Pick<CompanyArtifact, "source" | "mediaKind" | "contentType" | "title" | "contentPath">;

function fileIcon(file: FileLike): LucideIcon {
  switch (filePreviewKind(file)) {
    case "image":
      return ImageIcon;
    case "video":
      return Film;
    case "csv":
      return Table2;
    case "html":
      return Globe;
    case "document":
    case "markdown":
    case "text":
    case "pdf":
      return FileText;
    default:
      return File;
  }
}

export function FileKindIcon({ file, className }: { file: FileLike; className?: string }) {
  const Icon = fileIcon(file);
  return <Icon className={className} aria-hidden="true" />;
}

const MEDIA_KIND_LABELS: Record<string, string> = {
  image: "Image",
  video: "Video",
  text: "Text",
  document: "Document",
  file: "File",
  empty: "Empty",
};

/** "Document", "Image · png" and so on: what the file is, from what the list knows. */
export function fileKindLabel(file: FileLike): string {
  if (file.source === "document") return "Document";
  const subtype = file.contentType?.split("/")[1]?.split(";")[0]?.replace(/^x-/, "") ?? "";
  const base = MEDIA_KIND_LABELS[file.mediaKind] ?? "File";
  return subtype && subtype !== "plain" && subtype !== "octet-stream" ? `${base} · ${subtype}` : base;
}

/** Recent files are grouped by day, as in the prototype: Today, Yesterday, then by week and month. */
export function fileDayLabel(value: string | Date, now = new Date()): string {
  const date = new Date(value);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 24 * 60 * 60 * 1000;
  const time = date.getTime();
  if (time >= startOfToday) return "Today";
  if (time >= startOfToday - day) return "Yesterday";
  if (time >= startOfToday - 6 * day) return "Earlier this week";
  if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()) return "Earlier this month";
  return date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

export function groupFilesByDay<T extends { updatedAt: string | Date }>(files: readonly T[], now = new Date()) {
  const groups: { label: string; items: T[] }[] = [];
  for (const file of files) {
    const label = fileDayLabel(file.updatedAt, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(file);
    else groups.push({ label, items: [file] });
  }
  return groups;
}

export function FilesHeader({ title, query, onQueryChange, searchRef, children }: {
  title: string;
  query: string;
  onQueryChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <h1 className="min-w-0 truncate text-3xl font-semibold tracking-tight">{title}</h1>
      <label className="ml-auto flex h-9 w-full items-center gap-2.5 rounded-lg border border-border bg-(--rf-raised) px-3 text-(--rf-ink-3) focus-within:border-muted-foreground sm:w-80">
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              if (query) onQueryChange("");
              else event.currentTarget.blur();
            }
          }}
          aria-label="Search files"
          placeholder="Search files"
          className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-(--rf-ink-3)"
        />
        <kbd className="rounded border border-input px-1.5 font-mono text-xs">/</kbd>
      </label>
      {children}
    </div>
  );
}

export function FilesFilterBar({ kind, onKindChange, groupBy, onGroupByChange }: {
  kind: ArtifactKindFilter;
  onKindChange: (value: ArtifactKindFilter) => void;
  groupBy: ArtifactGroupBy;
  onGroupByChange: (value: ArtifactGroupBy) => void;
}) {
  const byTask = groupBy !== "none";
  const views: ReadonlyArray<readonly [ArtifactGroupBy, string]> = [["none", "Recent"], ["task", "By task"]];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div role="group" aria-label="Show" className="flex items-center gap-1">
        {views.map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === "none" ? !byTask : byTask}
            onClick={() => onGroupByChange(value)}
            className="h-8 rounded-lg px-3 text-sm text-muted-foreground hover:text-foreground aria-pressed:bg-(--rf-raised) aria-pressed:text-foreground"
          >
            {label}
          </button>
        ))}
      </div>
      <span aria-hidden="true" className="h-4 w-px bg-border" />
      <div role="group" aria-label="Filter files by type" className="flex flex-wrap items-center gap-1">
        {FILE_KIND_FILTERS.map((filter) => (
          <button
            key={filter.value}
            type="button"
            aria-pressed={kind === filter.value}
            onClick={() => onKindChange(filter.value)}
            className="h-7 rounded-full border border-transparent px-2.5 text-xs text-muted-foreground hover:text-foreground aria-pressed:border-input aria-pressed:text-foreground"
          >
            {filter.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FilesColumnHeader() {
  const cell = "font-mono text-xs uppercase tracking-wider text-(--rf-ink-3)";
  return (
    <div className="hidden h-8 items-center gap-3 border-b border-border px-2 md:flex" aria-hidden="true">
      <span className={cn(cell, "min-w-0 flex-1 pl-7")}>Name</span>
      <span className={cn(cell, "w-44 shrink-0")}>Sent in</span>
      <span className={cn(cell, "hidden w-32 shrink-0 lg:block")}>Kind</span>
      <span className={cn(cell, "w-20 shrink-0 text-right")}>Updated</span>
      <span className="w-16 shrink-0" />
    </div>
  );
}

function RowAction({ href, label, download, children }: { href: string; label: string; download?: boolean; children: ReactNode }) {
  return (
    <a
      href={href}
      aria-label={label}
      title={label}
      target={download ? undefined : "_blank"}
      rel="noreferrer"
      download={download || undefined}
      onClick={(event) => event.stopPropagation()}
      className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-(--rf-hover) hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </a>
  );
}

/** One file: type icon, name, the task and agent it came from, what it is, when it changed. Opens in place. */
export function FileRow({ file, onOpen }: { file: CompanyArtifact; onOpen: () => void }) {
  return (
    <li
      onClick={onOpen}
      className="group flex h-10 min-w-0 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-(--rf-raised) focus-within:bg-(--rf-raised)"
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        data-file-row=""
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none"
      >
        <FileKindIcon file={file} className="size-4 shrink-0 text-(--rf-ink-3)" />
        <span className="truncate text-foreground">{file.title}</span>
      </button>
      <span className="hidden w-44 shrink-0 items-center gap-2 truncate text-muted-foreground md:flex">
        <span className="shrink-0 font-mono text-xs">{file.issue.identifier}</span>
        <span className="truncate">{file.createdByAgent?.name ?? file.issue.title}</span>
      </span>
      <span className="hidden w-32 shrink-0 truncate text-muted-foreground lg:block">{fileKindLabel(file)}</span>
      <span className="w-20 shrink-0 text-right tabular-nums text-(--rf-ink-3)">{timeAgo(file.updatedAt)}</span>
      <span className="flex w-16 shrink-0 justify-end gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
        {file.openPath ? (
          <RowAction href={file.openPath} label={`Open ${file.title} in a new tab`}>
            <ExternalLink className="size-3.5" />
          </RowAction>
        ) : null}
        {file.downloadPath ? (
          <RowAction href={file.downloadPath} label={`Download ${file.title}`} download>
            <Download className="size-3.5" />
          </RowAction>
        ) : null}
      </span>
    </li>
  );
}

export function FilesDayGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col pb-3">
      <h2 className="px-2 pb-1.5 pt-3 text-sm text-(--rf-ink-3)">{label}</h2>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

/** A task that sent several files, in the By task view. Opens the task's files. */
export function FileStackRow({ group, to }: { group: CompanyArtifactGroup; to: string }) {
  return (
    <li>
      <Link
        to={to}
        className="flex h-10 min-w-0 items-center gap-3 rounded-lg px-2 text-sm hover:bg-(--rf-raised) focus-visible:bg-(--rf-raised) focus-visible:outline-none"
      >
        <Layers className="size-4 shrink-0 text-(--rf-ink-3)" aria-hidden="true" />
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{group.issue.identifier}</span>
        <span className="min-w-0 flex-1 truncate text-foreground">{group.title}</span>
        <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
          {group.count} {group.count === 1 ? "file" : "files"}
        </span>
        <span className="w-20 shrink-0 text-right tabular-nums text-(--rf-ink-3)">{timeAgo(group.updatedAt)}</span>
      </Link>
    </li>
  );
}

export function FilesProjects({ projects, selected, onSelect }: {
  projects: readonly { id: string; name: string }[];
  selected: string | null;
  onSelect: (projectId: string | null) => void;
}) {
  if (projects.length === 0) return null;
  const item = "flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground aria-pressed:bg-(--rf-raised) aria-pressed:text-foreground";
  return (
    <nav aria-label="Projects" className="flex flex-col gap-0.5">
      <h2 className="px-2 pb-1.5 text-base font-semibold">Projects</h2>
      <button type="button" aria-pressed={selected === null} onClick={() => onSelect(null)} className={item}>
        <Layers className="size-4 shrink-0 text-(--rf-ink-3)" aria-hidden="true" />
        <span className="truncate">All files</span>
      </button>
      {projects.map((project) => (
        <button key={project.id} type="button" aria-pressed={selected === project.id} onClick={() => onSelect(project.id)} className={item}>
          <Folder className="size-4 shrink-0 text-(--rf-ink-3)" aria-hidden="true" />
          <span className="truncate">{project.name}</span>
        </button>
      ))}
    </nav>
  );
}

export function FilesEmpty({ message, onClear }: { message: string; onClear?: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 px-2 py-6">
      <p className="text-sm text-muted-foreground">{message}</p>
      {onClear ? (
        <button type="button" onClick={onClear} className="text-sm text-foreground underline-offset-4 hover:underline">
          Clear filters
        </button>
      ) : null}
    </div>
  );
}

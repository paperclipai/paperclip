import { Code2, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";

export type FilePreviewMode = "rendered" | "raw";

export function FilePreviewModeToggle({ mode, onChange, label, rawDisabled = false, rawDisabledTitle }: {
  mode: FilePreviewMode;
  onChange: (mode: FilePreviewMode) => void;
  label: string;
  rawDisabled?: boolean;
  rawDisabledTitle?: string;
}) {
  return (
    <div className="flex gap-1" role="group" aria-label={label}>
      <Button type="button" size="icon-sm" variant={mode === "rendered" ? "secondary" : "ghost"} aria-label="Rendered" title="Rendered" aria-pressed={mode === "rendered"} onClick={() => onChange("rendered")}>
        <Eye aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant={mode === "raw" && !rawDisabled ? "secondary" : "ghost"}
        aria-label="Raw"
        title={rawDisabled ? (rawDisabledTitle ?? "Raw view unavailable for large files") : "Raw"}
        aria-pressed={mode === "raw" && !rawDisabled}
        disabled={rawDisabled}
        onClick={() => onChange("raw")}
      >
        <Code2 aria-hidden />
      </Button>
    </div>
  );
}

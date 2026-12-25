import {
  Bug,
  FileText,
  FlaskConical,
  GitPullRequest,
  LifeBuoy,
  MessageSquare,
  Repeat,
  Sunrise,
} from "lucide-react";
import type { RoutineTemplateIcon } from "@paperclipai/shared";
import { cn } from "@/lib/utils";

const ICON_MAP: Record<RoutineTemplateIcon, typeof Repeat> = {
  sunrise: Sunrise,
  "git-pull-request": GitPullRequest,
  "flask-conical": FlaskConical,
  bug: Bug,
  "message-square": MessageSquare,
  "life-buoy": LifeBuoy,
  "file-text": FileText,
  repeat: Repeat,
};

export function TemplateIcon({
  icon,
  size = "md",
  className,
}: {
  icon?: RoutineTemplateIcon | null;
  size?: "sm" | "md";
  className?: string;
}) {
  const Icon = (icon ? ICON_MAP[icon] : null) ?? Repeat;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center rounded-lg border border-border/70 bg-background text-foreground",
        size === "sm" ? "size-7" : "size-8",
        className,
      )}
    >
      <Icon className={size === "sm" ? "size-3.5" : "size-4"} />
    </span>
  );
}

import {
  Briefcase,
  Building2,
  FolderLock,
  Lock,
  Server,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TeamIconName } from "./types";

export const TEAM_COLOR_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "var(--agent-1a)", label: "Cobalt" },
  { value: "var(--agent-2a)", label: "Emerald" },
  { value: "var(--agent-4a)", label: "Amber" },
  { value: "var(--agent-6a)", label: "Violet" },
  { value: "var(--agent-8a)", label: "Coral" },
  { value: "var(--agent-9a)", label: "Teal" },
];

export const TEAM_ICON_OPTIONS: ReadonlyArray<{ value: TeamIconName; label: string; Icon: LucideIcon }> = [
  { value: "users", label: "Team", Icon: Users },
  { value: "shield-alert", label: "Quarantine / Triage", Icon: ShieldAlert },
  { value: "briefcase", label: "Sales / Business", Icon: Briefcase },
  { value: "lock", label: "Confidential", Icon: Lock },
  { value: "server", label: "Infra / SRE", Icon: Server },
  { value: "folder-lock", label: "Deal Room", Icon: FolderLock },
  { value: "building", label: "Operations", Icon: Building2 },
  { value: "sparkles", label: "Product / R&D", Icon: Sparkles },
];

export function resolveTeamIcon(icon: TeamIconName | null | undefined): LucideIcon {
  const match = TEAM_ICON_OPTIONS.find((item) => item.value === icon);
  return match?.Icon ?? Users;
}

export function TeamBadge({
  icon,
  color,
  size = "md",
  className,
}: {
  icon?: TeamIconName | null;
  color?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const Icon = resolveTeamIcon(icon);
  const sizeClass =
    size === "sm"
      ? "size-6 rounded-md [&>svg]:size-3.5"
      : size === "lg"
        ? "size-10 rounded-lg [&>svg]:size-5"
        : "size-8 rounded-md [&>svg]:size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center border border-border bg-muted text-foreground",
        sizeClass,
        className,
      )}
      style={
        color
          ? {
              backgroundColor: `color-mix(in srgb, ${color} 16%, var(--background))`,
              borderColor: `color-mix(in srgb, ${color} 34%, var(--border))`,
              color,
            }
          : undefined
      }
    >
      <Icon />
    </span>
  );
}

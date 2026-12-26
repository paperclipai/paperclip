import { MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useCompany } from "@/context/CompanyContext";
import { useOptionalMinichat } from "@/context/MinichatContext";
import { useExperimentalMinichat } from "@/lib/experimental-minichat";
import { cn } from "@/lib/utils";
import type { MinichatPageContext } from "./types";

export interface MinichatTriggerButtonProps {
  context: MinichatPageContext;
  open: boolean;
  minimized?: boolean;
  unreadCount?: number;
  onClick: () => void;
  className?: string;
}

/**
 * Pure presentational icon button for Minichat triggers (shared by `<MinichatTrigger />`
 * and Storybook stories).
 */
export function MinichatTriggerButton({
  context,
  open,
  minimized = false,
  unreadCount = 0,
  onClick,
  className,
}: MinichatTriggerButtonProps) {
  const active = open && !minimized;
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="minichat-trigger"
            aria-label={`Open Minichat for ${context.kindLabel}: ${context.entityTitle}`}
            aria-pressed={active}
            onClick={onClick}
            className={cn(
              "relative size-8 rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
              active && "bg-selected text-foreground",
              className,
            )}
          >
            <MessageSquare className="size-4" aria-hidden="true" />
            {unreadCount > 0 && !active && (
              <span
                aria-label={`${unreadCount} unread`}
                className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-(--interactive) ring-2 ring-background"
              />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span>
            {context.kindLabel.toLowerCase().endsWith("s")
              ? `Chat about ${context.kindLabel.toLowerCase()}`
              : `Chat about this ${context.kindLabel.toLowerCase()}`}
          </span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export interface MinichatTriggerProps {
  context: MinichatPageContext;
  className?: string;
}

/**
 * Drop-in header/toolbar trigger button for any Paperclip page.
 * Renders nothing when Settings -> Experimental -> Minichat is Off.
 */
export function MinichatTrigger({ context, className }: MinichatTriggerProps) {
  const enabled = useExperimentalMinichat();
  const minichat = useOptionalMinichat();
  const { selectedCompanyId } = useCompany();

  if (!enabled || !minichat) return null;

  const isOpenForPage =
    minichat.open && minichat.context?.pageUrl === context.pageUrl;

  return (
    <MinichatTriggerButton
      context={context}
      open={isOpenForPage}
      minimized={isOpenForPage ? minichat.minimized : false}
      onClick={() => minichat.toggleMinichat(context, selectedCompanyId)}
      className={className}
    />
  );
}

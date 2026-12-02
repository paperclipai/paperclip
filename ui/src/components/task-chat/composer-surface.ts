import { cn } from "@/lib/utils";

export function taskChatComposerSurfaceClasses(streamlined: boolean) {
  return cn(
    "paperclip-task-chat-composer bg-card p-(--control-inset-3)",
    streamlined
      ? "rounded-(--radius-task-composer) border border-border shadow-(--shadow-task-composer) dark:border-0 dark:bg-muted dark:shadow-none"
      : "rounded-xl",
  );
}

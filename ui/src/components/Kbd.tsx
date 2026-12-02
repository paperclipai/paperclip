import { cn } from "@/lib/utils";

/**
 * A keyboard hint shown on a button or menu row, e.g. <Kbd reveal keys={["G", "I"]} />.
 * Quiet by design: it labels the shortcut, it never competes with the label.
 */
export function Kbd({ keys, reveal = false, className }: { keys: readonly string[] | string; reveal?: boolean; className?: string }) {
  const list = typeof keys === "string" ? [keys] : keys;
  return (
    <span aria-hidden="true" className={cn("ml-auto inline-flex shrink-0 items-center gap-0.5", reveal && "kbd-on-hover pointer-coarse:hidden", className)}>
      {list.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border px-1 font-mono text-(length:--text-micro) font-medium text-(--rf-ink-3)"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

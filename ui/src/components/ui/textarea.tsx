import { uiStyle } from "@/lib/ui-refresh"
import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-(length:--rad-3)",
        "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
        "flex field-sizing-content min-h-16 min-w-0 w-full max-w-full rounded-md border bg-transparent px-3 py-2 text-base transition-(--tp-color-box-shadow) outline-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        uiStyle("dark:bg-input/30 shadow-xs focus-visible:ring-ring/50", "focus-visible:ring-ring/25"),
        className
      )}
      {...props}
    />
  )
}

export { Textarea }

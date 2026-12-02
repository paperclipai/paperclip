import * as React from "react"

import { cn } from "@/lib/utils"
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground dark:bg-input/30 border-input h-(--control-size-10) w-full min-w-0 rounded-md border bg-transparent px-(--control-inset-3) py-(--control-inset-1) text-base transition-(--tp-color-box-shadow) outline-none file:inline-flex file:h-(--control-size-7) file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)",
        "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
        // Password fields hold secrets: never recorded by product analytics.
        type === "password" && ANALYTICS_NO_CAPTURE_CLASS,
        className
      )}
      {...props}
    />
  )
}

export { Input }

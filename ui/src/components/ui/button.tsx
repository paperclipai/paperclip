import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-(--control-inset-2) whitespace-nowrap rounded-md text-sm font-medium transition-(--tp-color-background-color-border-color-box-shadow-opacity) disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3) aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default: "bg-action text-action-foreground hover:bg-action/90",
        cta: "bg-foreground text-background hover:bg-foreground/90",
        destructive:
          "bg-(--rf-failed-bg) text-(--rf-failed) hover:opacity-90 focus-visible:ring-destructive/20",
        outline:
          "border border-input bg-transparent hover:bg-accent hover:text-accent-foreground",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-(--control-size-9) px-(--control-inset-4) py-(--control-inset-2) has-[>svg]:px-(--control-inset-3)",
        xs: "h-(--control-size-7) gap-1.5 rounded-sm px-2.5 text-xs has-[>svg]:px-(--control-inset-2) [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--control-size-8) gap-1.5 px-(--control-inset-3) has-[>svg]:px-2.5",
        lg: "h-(--control-size-10) px-6 has-[>svg]:px-(--control-inset-4)",
        icon: "size-(--control-size-7)",
        "icon-xs": "size-(--control-size-6) rounded-sm [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-(--control-size-7)",
        "icon-lg": "size-(--control-size-10)",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

const Button = React.forwardRef<
  HTMLButtonElement,
  React.ComponentProps<"button"> &
    VariantProps<typeof buttonVariants> & {
      asChild?: boolean
    }
>(function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}, ref) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      ref={ref}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
})

Button.displayName = "Button"

export { Button, buttonVariants }

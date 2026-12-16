"use client"

import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "bg-foreground text-background animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-fit origin-(--radix-tooltip-content-transform-origin) rounded-md px-3 py-1.5 text-xs text-balance",
          className
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="bg-foreground fill-foreground z-50 size-2.5 translate-y-(--sz-calc-28) rotate-45 rounded-(--rad-2)" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") {
        ref(node);
      } else {
        (ref as { current: T | null }).current = node;
      }
    }
  };
}

type LazyTooltipTriggerProps = {
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel?: (event: React.PointerEvent<HTMLElement>) => void;
  onFocus?: (event: React.FocusEvent<HTMLElement>) => void;
  onBlur?: (event: React.FocusEvent<HTMLElement>) => void;
  ref?: React.Ref<HTMLElement>;
};

/**
 * Defers mounting Radix `<Tooltip>` / `<TooltipTrigger>` / `<TooltipContent>`
 * until a non-touch pointer hovers or keyboard focus enters the trigger.
 * Avoids mounting hundreds of Radix tooltip trees in large lists while
 * preserving Radix's touch-ignore behavior on mobile taps.
 */
function LazyHoverTooltip({
  content,
  side,
  sideOffset,
  contentClassName,
  children,
}: {
  content: React.ReactNode;
  side?: React.ComponentProps<typeof TooltipContent>["side"];
  sideOffset?: React.ComponentProps<typeof TooltipContent>["sideOffset"];
  contentClassName?: string;
  children: React.ReactElement<LazyTooltipTriggerProps>;
}) {
  const [activated, setActivated] = React.useState(false);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const restoreFocusRef = React.useRef(false);
  const isFocusedRef = React.useRef(false);
  const lastPointerTypeRef = React.useRef<string | null>(null);

  React.useLayoutEffect(() => {
    if (!activated || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const node = triggerRef.current;
    if (node && document.activeElement !== node) {
      node.focus({ preventScroll: true });
    }
  }, [activated]);

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (!nextOpen && !isFocusedRef.current) {
      setActivated(false);
    }
  }, []);

  if (!activated) {
    const childProps = children.props;
    return React.cloneElement(children, {
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        lastPointerTypeRef.current = event.pointerType;
        childProps.onPointerDown?.(event);
      },
      onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
        lastPointerTypeRef.current = event.pointerType;
        childProps.onPointerEnter?.(event);
        if (event.pointerType === "touch") return;
        setActivated(true);
      },
      onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
        if (event.pointerType === "touch") {
          lastPointerTypeRef.current = null;
        }
        childProps.onPointerLeave?.(event);
      },
      onPointerCancel: (event: React.PointerEvent<HTMLElement>) => {
        lastPointerTypeRef.current = null;
        childProps.onPointerCancel?.(event);
      },
      onFocus: (event: React.FocusEvent<HTMLElement>) => {
        childProps.onFocus?.(event);
        const pointerType = lastPointerTypeRef.current;
        lastPointerTypeRef.current = null;
        if (pointerType === "touch") return;
        isFocusedRef.current = true;
        restoreFocusRef.current = true;
        setActivated(true);
      },
    });
  }

  const childProps = children.props;
  const triggerChild = React.cloneElement(children, {
    ref: mergeRefs(childProps.ref, (node: HTMLElement | null) => {
      triggerRef.current = node;
    }),
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      childProps.onFocus?.(event);
      isFocusedRef.current = true;
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      childProps.onBlur?.(event);
      isFocusedRef.current = false;
      setActivated(false);
    },
  });

  return (
    <Tooltip defaultOpen onOpenChange={handleOpenChange}>
      <TooltipTrigger asChild>{triggerChild}</TooltipTrigger>
      <TooltipContent side={side} sideOffset={sideOffset} className={contentClassName}>
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, LazyHoverTooltip }

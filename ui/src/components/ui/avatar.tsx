import * as React from "react"
import { Avatar as AvatarPrimitive } from "radix-ui"

import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url"
import { cn } from "@/lib/utils"
import { useAvatarInitials } from "./avatar-initials"

type AvatarSize = "default" | "xs" | "sm" | "lg"

const AVATAR_THUMBNAIL_SIZES: Record<AvatarSize, number> = {
  xs: 48,
  sm: 48,
  default: 64,
  lg: 96,
}

const AvatarSizeContext = React.createContext<AvatarSize>("default")

function Avatar({
  className,
  size = "default",
  shape = "circle",
  ...props
}: React.ComponentProps<typeof AvatarPrimitive.Root> & {
  size?: AvatarSize
  shape?: "circle" | "square"
}) {
  return (
    <AvatarSizeContext.Provider value={size}>
      <AvatarPrimitive.Root
        data-slot="avatar"
        data-size={size}
        data-shape={shape}
        className={cn(
          "group/avatar relative flex size-8 shrink-0 overflow-hidden select-none data-[size=lg]:size-10 data-[size=sm]:size-6 data-[size=xs]:size-5",
          shape === "square" ? "rounded-md" : "rounded-full",
          className
        )}
        {...props}
      />
    </AvatarSizeContext.Provider>
  )
}

function AvatarImage({
  className,
  src,
  thumbnailSize,
  ...props
}: React.ComponentProps<typeof AvatarPrimitive.Image> & {
  thumbnailSize?: number | false
}) {
  const avatarSize = React.useContext(AvatarSizeContext)
  const resolvedSrc =
    typeof src === "string" && thumbnailSize !== false
      ? (withArtifactThumbnailSize(src, thumbnailSize ?? AVATAR_THUMBNAIL_SIZES[avatarSize]) ?? src)
      : src

  return (
    <AvatarPrimitive.Image
      data-slot="avatar-image"
      className={cn("aspect-square size-full object-cover", className)}
      src={resolvedSrc}
      {...props}
    />
  )
}

function AvatarFallback({
  className,
  children,
  ...props
}: React.ComponentProps<typeof AvatarPrimitive.Fallback>) {
  const initials = useAvatarInitials(typeof children === "string" ? children : "")
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      className={cn(
        "bg-muted text-muted-foreground flex size-full items-center justify-center rounded-full text-sm group-data-[shape=square]/avatar:rounded-md group-data-[size=sm]/avatar:text-xs group-data-[size=xs]/avatar:text-(length:--text-nano)",
        className
      )}
      {...props}
    >
      {typeof children === "string" ? initials : children}
    </AvatarPrimitive.Fallback>
  )
}

function AvatarBadge({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="avatar-badge"
      className={cn(
        "bg-primary text-primary-foreground ring-background absolute right-0 bottom-0 z-10 inline-flex items-center justify-center rounded-full ring-2 select-none",
        "group-data-[size=sm]/avatar:size-2 group-data-[size=sm]/avatar:[&>svg]:hidden",
        "group-data-[size=default]/avatar:size-2.5 group-data-[size=default]/avatar:[&>svg]:size-2",
        "group-data-[size=lg]/avatar:size-3 group-data-[size=lg]/avatar:[&>svg]:size-2",
        className
      )}
      {...props}
    />
  )
}

function AvatarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group"
      className={cn(
        "*:data-[slot=avatar]:ring-background group/avatar-group flex -space-x-2 *:data-[slot=avatar]:ring-2",
        className
      )}
      {...props}
    />
  )
}

function AvatarGroupCount({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn(
        "bg-muted text-muted-foreground ring-background relative flex size-8 shrink-0 items-center justify-center rounded-full text-sm ring-2 group-has-data-[size=lg]/avatar-group:size-10 group-has-data-[size=sm]/avatar-group:size-6 [&>svg]:size-4 group-has-data-[size=lg]/avatar-group:[&>svg]:size-5 group-has-data-[size=sm]/avatar-group:[&>svg]:size-3",
        className
      )}
      {...props}
    />
  )
}

export {
  Avatar,
  AvatarImage,
  AvatarFallback,
  AvatarBadge,
  AvatarGroup,
  AvatarGroupCount,
}

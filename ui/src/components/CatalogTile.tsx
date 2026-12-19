import type { ReactNode } from "react";

export function CatalogTile({
  name, icon, onOpen, actions, description, children, ...attributes
}: {
  name: string;
  icon: ReactNode;
  onOpen: () => void;
  actions?: ReactNode;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div
      role="listitem"
      {...attributes}
      className="group relative flex min-w-0 flex-col gap-3 rounded-2xl bg-muted/50 p-5 transition-colors hover:bg-muted [content-visibility:auto] [contain-intrinsic-size:auto_var(--sz-11_5rem)]"
    >
      <div className="flex min-h-8 items-center gap-3">
        {icon}
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
          <button
            type="button"
            title={name}
            className="block max-w-full truncate text-left outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
            onClick={onOpen}
          >
            {name}
          </button>
        </h3>
        {actions}
      </div>
      <p className="line-clamp-2 min-h-10 text-sm leading-5 text-muted-foreground">{description}</p>
      {children}
    </div>
  );
}

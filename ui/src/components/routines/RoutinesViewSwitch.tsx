import { ChevronDown, LayoutGrid, Repeat, type LucideIcon } from "lucide-react";
import type { MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Link } from "@/lib/router";

type RoutinesView = "mine" | "directory";

const views: { value: RoutinesView; label: string; href: string; icon: LucideIcon }[] = [
  { value: "mine", label: "My routines", href: "/routines", icon: Repeat },
  { value: "directory", label: "Directory", href: "/routines/directory", icon: LayoutGrid },
];

/** Route navigation with the canonical tab appearance; a menu on narrow screens so it fits beside the list controls. */
export function RoutinesViewSwitch({
  activeView,
  onSelectView,
}: {
  activeView: RoutinesView;
  /** Replaces navigation in isolated Storybook previews. */
  onSelectView?: (view: RoutinesView) => void;
}) {
  const linkProps = (view: (typeof views)[number]) => ({
    to: view.href,
    "aria-current": activeView === view.value ? ("page" as const) : undefined,
    onClick: onSelectView
      ? (event: MouseEvent) => {
          event.preventDefault();
          onSelectView(view.value);
        }
      : undefined,
  });

  const activeItem = views.find((view) => view.value === activeView)!;
  const ActiveIcon = activeItem.icon;

  return (
    <>
      <nav aria-label="Routines view" className="hidden sm:block">
        <div data-canonical-tabs="standard" className="canonical-tab-list">
          {views.map((view) => {
            const Icon = view.icon;
            return (
              <Link
                key={view.value}
                {...linkProps(view)}
                className="canonical-tab gap-1.5"
                data-state={activeView === view.value ? "active" : "inactive"}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                {view.label}
              </Link>
            );
          })}
        </div>
      </nav>
      <div className="sm:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="design-toolbar-button design-view-trigger gap-1.5">
              <ActiveIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {activeItem.label}
              <ChevronDown aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {views.map((view) => {
              const Icon = view.icon;
              return (
                <DropdownMenuItem key={view.value} asChild>
                  <Link {...linkProps(view)} className="gap-2">
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    {view.label}
                  </Link>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

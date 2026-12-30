import { ChevronDown } from "lucide-react";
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

const views: { value: RoutinesView; label: string; href: string }[] = [
  { value: "mine", label: "My routines", href: "/routines" },
  { value: "directory", label: "Directory", href: "/routines/directory" },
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

  return (
    <>
      <nav aria-label="Routines view" className="hidden sm:block">
        <div data-canonical-tabs="standard" className="canonical-tab-list">
          {views.map((view) => (
            <Link
              key={view.value}
              {...linkProps(view)}
              className="canonical-tab"
              data-state={activeView === view.value ? "active" : "inactive"}
            >
              {view.label}
            </Link>
          ))}
        </div>
      </nav>
      <div className="sm:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="design-toolbar-button design-view-trigger">
              {views.find((view) => view.value === activeView)!.label}
              <ChevronDown aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {views.map((view) => (
              <DropdownMenuItem key={view.value} asChild>
                <Link {...linkProps(view)}>{view.label}</Link>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { Badge } from "@/components/ui/badge";
import { useCompany } from "@/context/CompanyContext";
import { useStreamlinedUiEnabled } from "@/hooks/useStreamlinedUiEnabled";
import { usePendingMcpSkillReviewCount } from "@/components/skills/ConnectedAppSkills";
import { SKILLS_NAVIGATION_HREFS, type SkillsNavigationView } from "@/pages/skills/skills-navigation";

const views = [
  { value: "installed", label: "Installed" },
  { value: "discover", label: "Discover" },
  { value: "review", label: "Review" },
  { value: "authored", label: "My Skills" },
] as const;

/** Route navigation with the canonical tab appearance. Sources stays in the actions menu. */
export function SkillsNavigationTabs({
  activeView,
  reviewCount,
}: {
  activeView: SkillsNavigationView;
  reviewCount?: number;
}) {
  const { selectedCompanyId } = useCompany();
  const queriedReviewCount = usePendingMcpSkillReviewCount(
    reviewCount === undefined ? selectedCompanyId : null,
  );
  const badgeCount = reviewCount ?? queriedReviewCount;

  return (
    <nav aria-label="Skills views" data-canonical-tabs="standard" className="canonical-tab-list">
      {views.map((view) => (
        <Link
          key={view.value}
          to={SKILLS_NAVIGATION_HREFS[view.value]}
          className="canonical-tab"
          data-state={activeView === view.value ? "active" : "inactive"}
          aria-current={activeView === view.value ? "page" : undefined}
        >
          <span>{view.label}</span>
          {view.value === "review" && badgeCount > 0 ? (
            <Badge
              className="count-unread count-compact"
              data-skills-review-badge
              aria-label={`${badgeCount} pending skill ${badgeCount === 1 ? "review" : "reviews"}`}
            >
              {badgeCount > 99 ? "99+" : badgeCount}
            </Badge>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

/** Standalone Skills pages share navigation beneath their own header controls. */
export function SkillsPageNavigation({ activeView, fallback = null }: { activeView: SkillsNavigationView; fallback?: ReactNode }) {
  const { enabled } = useStreamlinedUiEnabled();
  return enabled ? <div className="shrink-0 border-b border-border px-3 py-2"><SkillsNavigationTabs activeView={activeView} /></div> : fallback;
}

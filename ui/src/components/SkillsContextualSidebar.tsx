import { GithubIcon } from "@/components/icons/github-icon";
import { Compass, Library, PencilRuler, ShieldCheck } from "lucide-react";
import { useLocation } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import { usePendingMcpSkillReviewCount } from "@/components/skills/ConnectedAppSkills";
import {
  resolveSkillsNavigationView,
  SKILLS_NAVIGATION_HREFS,
} from "@/pages/skills/skills-navigation";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { SidebarNavItem } from "./SidebarNavItem";
import { contextualSidebarStyles } from "./contextual-sidebar-styles";

export {
  resolveSkillsDiscoveryView,
  resolveSkillsNavigationView,
  SKILLS_NAVIGATION_HREFS,
  withSkillsDiscoveryView,
  type SkillsNavigationView,
} from "@/pages/skills/skills-navigation";

export function SkillsContextualSidebar() {
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const activeView = resolveSkillsNavigationView(location.pathname, location.search);
  const reviewCount = usePendingMcpSkillReviewCount(selectedCompanyId);

  return (
    <ContextualSidebarFrame
      surface="skills"
      title="Skills"
      icon={Library}
      fallbackTo="/dashboard"
      showHeader={false}
      className="border-r border-border bg-background"
    >
      <nav
        aria-label="Skills"
        data-slot="contextual-sidebar-nav"
        className={contextualSidebarStyles.nav}
      >
        <div data-slot="contextual-sidebar-group" className={contextualSidebarStyles.group}>
          <SidebarNavItem
            to={SKILLS_NAVIGATION_HREFS.installed}
            label="Installed"
            icon={Library}
            active={activeView === "installed"}
            end
          />
          <SidebarNavItem
            to={SKILLS_NAVIGATION_HREFS.discover}
            label="Discover"
            icon={Compass}
            active={activeView === "discover"}
            end
          />
          <SidebarNavItem
            to={SKILLS_NAVIGATION_HREFS.review}
            label="Review"
            icon={ShieldCheck}
            active={activeView === "review"}
            badge={reviewCount}
            badgeLabel={reviewCount === 1 ? "pending skill review" : "pending skill reviews"}
            end
          />
          <SidebarNavItem to={SKILLS_NAVIGATION_HREFS.sources} label="Sources" icon={GithubIcon} active={activeView === "sources"} />
        </div>

        <div data-slot="contextual-sidebar-section" className={contextualSidebarStyles.section}>
          <div
            data-slot="contextual-sidebar-section-label"
            className={contextualSidebarStyles.sectionLabel}
          >
            Author
          </div>
          <p
            data-slot="contextual-sidebar-section-description"
            className={contextualSidebarStyles.sectionDescription}
          >
            Skills you create, edit, and test.
          </p>
          <div data-slot="contextual-sidebar-group" className={contextualSidebarStyles.group}>
            <SidebarNavItem
              to={SKILLS_NAVIGATION_HREFS.authored}
              label="My Skills"
              icon={PencilRuler}
              active={activeView === "authored"}
            />
          </div>
        </div>
      </nav>
    </ContextualSidebarFrame>
  );
}

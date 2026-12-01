import { SettingsNav } from "./settings/SettingsNav";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { primarySidebarStyles } from "./primary-sidebar-styles";

export function CompanySettingsSidebar() {
  return (
    <ContextualSidebarFrame
      surface="settings"
      title="Settings"
      showHeader={false}
      className={primarySidebarStyles.surface}
    >
      <SettingsNav />
    </ContextualSidebarFrame>
  );
}

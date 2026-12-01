import { SettingsNav } from "./settings/SettingsNav";

export function CompanySettingsSidebar() {
  return (
    <aside className="flex h-full min-h-0 w-full flex-col border-r border-border bg-background">
      <SettingsNav />
    </aside>
  );
}

export interface SidebarOrderPreference {
  orderedIds: string[];
  updatedAt: Date | null;
}

/**
 * A user's ordered sidebar pins in one company. `pins` is null until the user
 * first saves pins there, so a client can tell "never set" from "unpinned all".
 */
export interface SidebarPinnedNavigationPreference {
  pins: string[] | null;
  updatedAt: Date | null;
}

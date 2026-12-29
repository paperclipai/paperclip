import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEVICE_STORAGE_KEYS } from "./device-storage";
import { isAccountStorageKey } from "./account-browser-data";

const src = path.resolve(import.meta.dirname, "..");

/** The module that reads and writes each device key. */
const OWNERS: Record<keyof typeof DEVICE_STORAGE_KEYS, string[]> = {
  pendingInviteToken: ["lib/invite-memory.ts"],
  cloudSignInAttempt: ["lib/cloud-sign-in.ts"],
  chunkLoadReloadAt: ["lib/chunk-load-recovery.ts"],
  chunkLoadReloadAttempts: ["lib/chunk-load-recovery.ts"],
  sharedPollPrefix: ["lib/cross-tab-poll.ts"],
  legacyUi: ["lib/ui-refresh.ts"],
  experimentalDecChatLayout: ["lib/experimental-dec-chat-layout.ts"],
  experimentalMinichat: ["lib/experimental-minichat.ts"],
  experimentalProjectBasedChats: ["lib/experimental-project-based-chats.ts"],
  theme: ["context/ThemeContext.tsx"],
  analyticsConsent: ["lib/analytics/product-analytics.ts"],
  localOperatorToken: ["lib/local-operator.ts"],
  sidebarWidth: ["components/SidebarShell.tsx"],
  coordinatorSidebarWidth: ["components/Layout.tsx"],
  panelVisible: ["context/PanelContext.tsx"],
  skillFolderRailWidth: ["components/folders/SkillFolderTree.tsx"],
  recordDetailDrawerWidth: ["components/records/RecordDetailContent.tsx"],
  artifactsLayout: ["pages/Artifacts.tsx"],
  diffLineWrap: ["lib/diff-line-wrap.ts"],
  skillStudioPaneSizes: ["pages/SkillStudio.tsx"],
  taskDetailPropertiesPaneWidth: ["components/PropertiesPanel.tsx"],
  designSandbox: ["context/DesignSandboxContext.tsx"],
  designSandboxSidebarWidth: ["components/Layout.tsx"],
  designSidebarWidth: ["../storybook/support/DesignPageShell.tsx"],
  designPropertiesPaneWidth: ["components/PropertiesPanel.tsx"],
  outageSimulator: ["api/client.ts"],
  selectionDebug: ["lib/document-annotation-debug.ts"],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.(test|stories)\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("device storage keys", () => {
  it("each owner reads its key from the registry", () => {
    expect(Object.keys(OWNERS).sort()).toEqual(Object.keys(DEVICE_STORAGE_KEYS).sort());
    for (const [name, owners] of Object.entries(OWNERS)) {
      for (const owner of owners) {
        expect(readFileSync(path.join(src, owner), "utf8"), `${owner} must use DEVICE_STORAGE_KEYS.${name}`)
          .toContain(`DEVICE_STORAGE_KEYS.${name}`);
      }
    }
  });

  it("no source file outside the registry spells a device key itself", () => {
    const registry = path.join(src, "lib/device-storage.ts");
    const offenders: string[] = [];
    for (const file of sourceFiles(src)) {
      if (file === registry) continue;
      const text = readFileSync(file, "utf8");
      for (const key of Object.values(DEVICE_STORAGE_KEYS)) {
        if (text.includes(`"${key}`) || text.includes(`'${key}`) || text.includes(`\`${key}`)) {
          offenders.push(`${path.relative(src, file)}: ${key}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps every registered key on sign-out", () => {
    for (const key of Object.values(DEVICE_STORAGE_KEYS)) expect(isAccountStorageKey(`${key}`)).toBe(false);
  });
});

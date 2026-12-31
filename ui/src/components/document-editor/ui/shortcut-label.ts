import { isMacPlatform } from "@/lib/keyboardShortcuts";

const OTHER_PLATFORM_KEYS: Record<string, string> = { "⌘": "Ctrl", "⌥": "Alt", "⇧": "Shift", "↩": "Enter" };
const KEY_ORDER = ["Ctrl", "Alt", "Shift"];

export function formatShortcut(shortcut: string): string {
  if (isMacPlatform() || !/[⌘⌥⇧↩]/.test(shortcut)) return shortcut;
  const symbols = shortcut.match(/[⌘⌥⇧↩]/g) ?? [];
  const rest = shortcut.replace(/[⌘⌥⇧↩]/g, "");
  const names = symbols.map((symbol) => OTHER_PLATFORM_KEYS[symbol]!);
  const modifiers = names.filter((name) => KEY_ORDER.includes(name)).sort((a, b) => KEY_ORDER.indexOf(a) - KEY_ORDER.indexOf(b));
  return [...modifiers, ...names.filter((name) => !KEY_ORDER.includes(name)), rest].filter(Boolean).join("+");
}

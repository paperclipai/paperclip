export const TEXT_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "purple", "pink"] as const;
export const HIGHLIGHT_COLORS = [
  "yellow",
  "green",
  "blue",
  "pink",
  "purple",
  "gray",
  "red",
  "orange",
  "teal",
] as const;
export const CELL_COLORS = HIGHLIGHT_COLORS;

export type TextColor = (typeof TEXT_COLORS)[number];
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

export const CALLOUT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

export const LINE_SPACINGS = [
  { value: "1", label: "Single" },
  { value: "1.15", label: "1.15" },
  { value: "1.5", label: "1.5" },
  { value: "2", label: "Double" },
] as const;

export const ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export type Alignment = (typeof ALIGNMENTS)[number];

export const MAX_INDENT = 8;

export function readIndent(value: unknown): number {
  const indent = Number(value);
  return Number.isInteger(indent) && indent > 0 ? Math.min(indent, MAX_INDENT) : 0;
}

export const PAGE_FONTS = ["sans", "serif", "mono"] as const;
export type PageFont = (typeof PAGE_FONTS)[number];

export interface PageSettings {
  headingFont: PageFont;
  bodyFont: PageFont;
  wide: boolean;
}

export const DEFAULT_PAGE_SETTINGS: PageSettings = { headingFont: "sans", bodyFont: "sans", wide: false };

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

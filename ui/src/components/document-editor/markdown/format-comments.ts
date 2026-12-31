import {
  ALIGNMENTS,
  DEFAULT_PAGE_SETTINGS,
  LINE_SPACINGS,
  PAGE_FONTS,
  isOneOf,
  readIndent,
  type PageSettings,
} from "../schema/format-options";

const BLOCK_FORMAT_COMMENT = /^<!--\s*doc:\s*([^<>]*?)\s*-->$/;
const PAGE_COMMENT = /^<!--\s*page:\s*([^<>]*?)\s*-->$/;
const TOC_COMMENT = /^<!--\s*toc\s*-->$/i;

function readFields(body: string): Map<string, string> {
  return new Map(
    body
      .split(/\s+/)
      .filter(Boolean)
      .map((field) => {
        const separator = field.indexOf("=");
        return separator === -1 ? [field, ""] : [field.slice(0, separator), field.slice(separator + 1)];
      }),
  );
}

export function isTableOfContentsComment(html: string): boolean {
  return TOC_COMMENT.test(html.trim());
}

export function parseBlockFormatComment(html: string): Record<string, unknown> | null {
  const match = html.trim().match(BLOCK_FORMAT_COMMENT);
  if (!match) return null;
  const fields = readFields(match[1]!);
  const align = fields.get("align");
  const lineSpacing = fields.get("line-spacing");
  return {
    align: isOneOf(ALIGNMENTS, align) && align !== "left" ? align : null,
    lineSpacing: LINE_SPACINGS.some((spacing) => spacing.value === lineSpacing) ? lineSpacing : null,
    spaceBefore: fields.has("space-before"),
    spaceAfter: fields.has("space-after"),
    indent: readIndent(fields.get("indent")),
  };
}

export function formatBlockFormatComment(attrs: Record<string, unknown>): string | null {
  const fields = [
    attrs.align ? `align=${attrs.align}` : null,
    attrs.lineSpacing ? `line-spacing=${attrs.lineSpacing}` : null,
    attrs.spaceBefore ? "space-before" : null,
    attrs.spaceAfter ? "space-after" : null,
    attrs.indent ? `indent=${attrs.indent}` : null,
  ].filter(Boolean);
  return fields.length > 0 ? `<!-- doc: ${fields.join(" ")} -->` : null;
}

export function parsePageComment(html: string): PageSettings | null {
  const match = html.trim().match(PAGE_COMMENT);
  if (!match) return null;
  const fields = readFields(match[1]!);
  const headingFont = fields.get("heading-font");
  const bodyFont = fields.get("body-font");
  return {
    headingFont: isOneOf(PAGE_FONTS, headingFont) ? headingFont : DEFAULT_PAGE_SETTINGS.headingFont,
    bodyFont: isOneOf(PAGE_FONTS, bodyFont) ? bodyFont : DEFAULT_PAGE_SETTINGS.bodyFont,
    wide: fields.get("width") === "wide",
  };
}

export function formatPageComment(settings: PageSettings | null): string | null {
  if (!settings) return null;
  const fields = [
    settings.headingFont !== DEFAULT_PAGE_SETTINGS.headingFont ? `heading-font=${settings.headingFont}` : null,
    settings.bodyFont !== DEFAULT_PAGE_SETTINGS.bodyFont ? `body-font=${settings.bodyFont}` : null,
    settings.wide ? "width=wide" : null,
  ].filter(Boolean);
  return fields.length > 0 ? `<!-- page: ${fields.join(" ")} -->` : null;
}

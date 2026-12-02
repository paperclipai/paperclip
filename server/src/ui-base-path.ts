const BASE_PATH_BLOCK_START = "<!-- PAPERCLIP_BASE_PATH_START -->";
const BASE_PATH_BLOCK_END = "<!-- PAPERCLIP_BASE_PATH_END -->";
const ROOT_ABSOLUTE_ATTRIBUTE = /(\s(?:src|href)=")(\/[^"]*)"/g;

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function alreadyPrefixed(url: string, basePath: string): boolean {
  const end = url.search(/[?#]/);
  const pathname = end === -1 ? url : url.slice(0, end);
  if (!pathname.startsWith(basePath)) return false;
  const rest = pathname.slice(basePath.length);
  return rest === "" || rest.startsWith("/");
}

function prefixRootAbsoluteUrls(html: string, basePath: string): string {
  return html.replace(ROOT_ABSOLUTE_ATTRIBUTE, (match, attribute: string, url: string) => {
    if (url.startsWith("//")) return match;
    if (alreadyPrefixed(url, basePath)) return match;
    return `${attribute}${basePath}${url}"`;
  });
}

function renderBasePathBlock(basePath: string): string {
  return [
    BASE_PATH_BLOCK_START,
    `<meta name="paperclip-base-path" content="${escapeHtmlAttribute(basePath)}" />`,
    BASE_PATH_BLOCK_END,
  ].join("\n");
}

function publishBasePath(html: string, basePath: string): string {
  const start = html.indexOf(BASE_PATH_BLOCK_START);
  if (start === -1) return html;
  const end = html.indexOf(BASE_PATH_BLOCK_END, start);
  if (end === -1) return html;
  return (
    html.slice(0, start)
    + renderBasePathBlock(basePath)
    + html.slice(end + BASE_PATH_BLOCK_END.length)
  );
}

export function applyBasePathToHtml(html: string, basePath: string): string {
  if (basePath === "") return html;
  return prefixRootAbsoluteUrls(publishBasePath(html, basePath), basePath);
}

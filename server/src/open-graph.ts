const OPEN_GRAPH_BLOCK_START = "<!-- PAPERCLIP_OPEN_GRAPH_START -->";
const OPEN_GRAPH_BLOCK_END = "<!-- PAPERCLIP_OPEN_GRAPH_END -->";

export type RouteOpenGraphMetadata = {
  title: string;
  description: string;
  imageUrl: string;
  canonicalUrl: string | null;
};

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizeConfiguredOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveConfiguredPublicOrigin(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return (
    normalizeConfiguredOrigin(env.PAPERCLIP_PUBLIC_URL) ??
    normalizeConfiguredOrigin(env.PAPERCLIP_AUTH_PUBLIC_BASE_URL) ??
    normalizeConfiguredOrigin(env.BETTER_AUTH_URL) ??
    normalizeConfiguredOrigin(env.BETTER_AUTH_BASE_URL) ??
    normalizeConfiguredOrigin(env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL)
  );
}

function normalizePathname(rawUrlOrPath: string): string {
  const stripped = rawUrlOrPath.split(/[?#]/, 1)[0] ?? "/";
  const trimmed = stripped.trim();
  if (!trimmed) return "/";
  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  return collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
}

function classifyRoute(pathname: string): {
  title: string;
  description: string;
  canonicalPath: string;
} {
  const segments = pathname.split("/").filter(Boolean);
  const first = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();

  if (first === "chat-identity" && second === "confirm") {
    return {
      title: "Confirm your chat identity — Paperclip",
      description: "Link your chat account to Paperclip to work with your agents.",
      canonicalPath: "/chat-identity/confirm",
    };
  }
  if (first === "invite") {
    return {
      title: "You’re invited to Paperclip",
      description: "Accept your invitation and join your Paperclip workspace.",
      canonicalPath: "/invite",
    };
  }
  if (first === "issues" || second === "issues") {
    return {
      title: "Open task in Paperclip",
      description: "Review task details, progress, and agent updates in Paperclip.",
      canonicalPath: "/issues",
    };
  }
  if (first === "approvals" || second === "approvals") {
    return {
      title: "Review approval in Paperclip",
      description: "Approve or decline this agent action in Paperclip.",
      canonicalPath: "/approvals",
    };
  }
  if (
    first === "connections" ||
    second === "connections" ||
    first === "apps" ||
    second === "apps"
  ) {
    return {
      title: "Connect app in Paperclip",
      description: "Review and authorize this app connection in Paperclip.",
      canonicalPath: "/connections",
    };
  }
  return {
    title: "Paperclip",
    description: "Control plane for AI-agent companies.",
    canonicalPath: "/",
  };
}

export function resolveRouteOpenGraph(
  rawUrlOrPath: string,
  publicOrigin: string | null = resolveConfiguredPublicOrigin(),
): RouteOpenGraphMetadata {
  const pathname = normalizePathname(rawUrlOrPath);
  const route = classifyRoute(pathname);
  const safeOrigin = normalizeConfiguredOrigin(publicOrigin ?? undefined);
  return {
    title: route.title,
    description: route.description,
    imageUrl: safeOrigin ? `${safeOrigin}/og-card.png` : "/og-card.png",
    canonicalUrl: safeOrigin ? `${safeOrigin}${route.canonicalPath}` : null,
  };
}

export function renderOpenGraphMetaTags(meta: RouteOpenGraphMetadata): string {
  const tags = [
    '<meta property="og:type" content="website" />',
    '<meta property="og:site_name" content="Paperclip" />',
    `<meta property="og:title" content="${escapeHtmlAttribute(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttribute(meta.description)}" />`,
    `<meta property="og:image" content="${escapeHtmlAttribute(meta.imageUrl)}" />`,
    '<meta property="og:image:width" content="1200" />',
    '<meta property="og:image:height" content="630" />',
    '<meta name="twitter:card" content="summary_large_image" />',
  ];
  if (meta.canonicalUrl) {
    tags.push(`<meta property="og:url" content="${escapeHtmlAttribute(meta.canonicalUrl)}" />`);
  }
  return tags.join("\n    ");
}

export function applyRouteOpenGraph(
  html: string,
  rawUrlOrPath: string,
  publicOrigin: string | null = resolveConfiguredPublicOrigin(),
): string {
  const start = html.indexOf(OPEN_GRAPH_BLOCK_START);
  const end = html.indexOf(OPEN_GRAPH_BLOCK_END);
  if (start === -1 || end === -1 || end < start) return html;
  const meta = resolveRouteOpenGraph(rawUrlOrPath, publicOrigin);
  const replacement = `${OPEN_GRAPH_BLOCK_START}\n    ${renderOpenGraphMetaTags(meta)}\n    ${OPEN_GRAPH_BLOCK_END}`;
  return `${html.slice(0, start)}${replacement}${html.slice(end + OPEN_GRAPH_BLOCK_END.length)}`;
}

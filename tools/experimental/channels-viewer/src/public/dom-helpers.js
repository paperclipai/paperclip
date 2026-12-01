export function loadJsonStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function saveJsonStorage(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadStringStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  } catch {
    return fallback;
  }
}

export function saveStringStorage(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage quota errors
  }
}

export function makeNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function avatarInitial(speaker) {
  const cleaned = String(speaker || "b").replace(/^@+/, "").trim();
  const match = /[A-Za-z0-9]/.exec(cleaned);
  return (match ? match[0] : "B").toUpperCase();
}

export function avatarToneClass(speaker) {
  const key = String(speaker || "board").trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `avatar-tone-${(hash >>> 0) % 8}`;
}

const KNOWN_STATUS_TONES = new Set([
  "todo",
  "in_progress",
  "in_review",
  "done",
  "blocked",
  "backlog",
]);

export function statusToneClass(status) {
  const key = String(status || "backlog").trim().toLowerCase();
  return `status-${KNOWN_STATUS_TONES.has(key) ? key : "backlog"}`;
}

export function cleanChannelPath(raw) {
  return String(raw || "").trim().replace(/^#+/, "").toLowerCase();
}

export function formatRelativeTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatDateBucket(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "today";
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startToday - startTarget) / 86_400_000);
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }).toLowerCase();
}

export function parseKvInput(raw) {
  const out = {};
  const tokens = String(raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq > 0) {
      const k = tok.slice(0, eq).trim();
      const v = tok.slice(eq + 1).trim();
      if (k && v) out[k] = v;
    }
  }
  return out;
}

export function appendFormattedText(container, rawText) {
  const text = String(rawText || "");
  const codeSpanRe = /`([^`\n]+)`/g;
  let lastIdx = 0;
  let match;
  while ((match = codeSpanRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      container.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    container.appendChild(makeNode("code", "inline-code", match[1]));
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

export function appendSchemaBlocks(container, blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const card = makeNode("div", "schema-card");
    const ref = `${b.schema || "schema"}@${b.version ?? 1}`;
    const titleBar = makeNode("div", "schema-card-title");
    titleBar.appendChild(makeNode("span", "schema-card-glyph", "{}"));
    titleBar.appendChild(makeNode("span", null, ref));
    card.appendChild(titleBar);
    card.appendChild(makeNode("pre", "schema-card-pre", JSON.stringify(b.data ?? {}, null, 2)));
    container.appendChild(card);
  }
}

export function resolveDisplayIdentity(session) {
  if (session?.activeProfile) return session.activeProfile;
  if (session?.whoami?.actorProfile) return session.whoami.actorProfile;
  if (session?.whoami?.agentName) return session.whoami.agentName;
  if (session?.whoami?.principalType === "local_trusted") return "board";
  return session?.whoami?.userId || "board";
}

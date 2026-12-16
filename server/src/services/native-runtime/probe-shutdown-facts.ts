const DIAGNOSTICS = {
  "provider suffix did not prove durable drain before bounded runner suspension: ": "drain",
  "runner did not prove durable suspension before checkpoint: ": "suspend",
  "native_session_settlement_incomplete ": "settle",
} as const;
const FLAGS = ["runnerSuspended", "runnerRetained", "providerDrained", "runnerIdentityMatches", "semanticResultsSettled", "retainedEventsDrained"];
const LABELS = ["commandStatus", "runnerLifecycle", "proofWindowEnd", "drainStatus", "failureCode"];

/** Keeps a Runner note's plain words: a word that could be part of a path, address, key or provider value becomes "*". */
const plainWords = (note: string) => note.slice(0, 400).split(/\s+/)
  .map(word => /^[A-Za-z][A-Za-z'-]{0,19}[.,;:]?$/.test(word) ? word : "*").join(" ").replace(/\*(?: \*)+/g, "*").slice(0, 240);

/**
 * Reads why a test's Runner has not confirmed its shutdown. The Runner's
 * diagnostics also carry process output, so only known flags, short labels and
 * numbers leave this function, and the plain words of the Runner's own notes.
 */
export function readProbeShutdownFacts(message: string): Record<string, unknown> | null {
  const prefix = (Object.keys(DIAGNOSTICS) as (keyof typeof DIAGNOSTICS)[]).find(candidate => message.startsWith(candidate));
  if (!prefix) return null;
  let value: Record<string, any>;
  try { value = JSON.parse(message.slice(prefix.length)); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const source = { ...value.suspensionState, ...value };
  const facts: Record<string, unknown> = { step: DIAGNOSTICS[prefix] };
  for (const key of FLAGS) if (typeof source[key] === "boolean") facts[key] = source[key];
  for (const key of LABELS) if (typeof source[key] === "string" && /^[a-z_]{1,40}$/.test(source[key])) facts[key] = source[key];
  if (Number.isSafeInteger(source.connections)) facts.connections = source.connections;
  if (Number.isSafeInteger(source.runnerExitCode)) facts.runnerExitCode = source.runnerExitCode;
  if (Array.isArray(source.runnerNotes)) {
    const notes = (source.runnerNotes as unknown[]).filter((note): note is string => typeof note === "string").slice(-4).map(plainWords);
    if (notes.length) facts.runnerNotes = notes;
  }
  facts.timings = Object.fromEntries(Object.entries(source.timings ?? {})
    .filter(([key, ms]) => /^[A-Za-z]{1,40}$/.test(key) && Number.isFinite(ms)).slice(0, 40));
  return facts;
}

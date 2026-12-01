import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/**
 * Company-wide instructions: one place in Settings > Instructions whose text
 * every agent in the company reads on every run, ahead of its own
 * instructions. Kept as a small file per company under the instance root, so
 * no schema change is needed. Agents' own instruction bundles are never
 * written to; the layer is added only to the read-only copy a run receives.
 */

export const COMPANY_INSTRUCTIONS_MAX_CHARS = 20_000;
const HISTORY_LIMIT = 50;

export const ADHD_MODE_RULES = [
  "The first line is the thing to do or answer, in bold.",
  "Steps are a numbered list of five or fewer, and the first one is small.",
  "No recap, no preamble, no closing offer.",
  "Work in progress says where it is in one clause.",
  "Time is given in units, or not at all.",
  "Errors give the cause, then the fix.",
] as const;

export interface CompanyInstructions {
  companyId: string;
  instructions: string;
  adhdMode: boolean;
  updatedAt: string | null;
  updatedByUserId: string | null;
}

export interface CompanyInstructionsUpdate {
  instructions?: string;
  adhdMode?: boolean;
}

function companyDir(companyId: string) {
  if (!/^[0-9a-f-]{8,64}$/i.test(companyId)) throw new Error("invalid company id");
  return path.resolve(resolvePaperclipInstanceRoot(), "company-instructions", companyId);
}

function empty(companyId: string): CompanyInstructions {
  return { companyId, instructions: "", adhdMode: false, updatedAt: null, updatedByUserId: null };
}

function normalize(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

async function writeAtomic(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, body, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function readCompanyInstructions(companyId: string): Promise<CompanyInstructions> {
  const raw = await fs.readFile(path.join(companyDir(companyId), "settings.json"), "utf8").catch(() => null);
  if (raw === null) return empty(companyId);
  try {
    const parsed = JSON.parse(raw) as Partial<CompanyInstructions>;
    return {
      companyId,
      instructions: typeof parsed.instructions === "string" ? parsed.instructions : "",
      adhdMode: parsed.adhdMode === true,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      updatedByUserId: typeof parsed.updatedByUserId === "string" ? parsed.updatedByUserId : null,
    };
  } catch {
    return empty(companyId);
  }
}

export async function updateCompanyInstructions(
  companyId: string,
  patch: CompanyInstructionsUpdate,
  userId: string | null,
): Promise<{ previous: CompanyInstructions; next: CompanyInstructions }> {
  const previous = await readCompanyInstructions(companyId);
  const instructions = patch.instructions === undefined ? previous.instructions : normalize(patch.instructions);
  if (instructions.length > COMPANY_INSTRUCTIONS_MAX_CHARS) {
    throw new Error(`Company instructions are limited to ${COMPANY_INSTRUCTIONS_MAX_CHARS} characters`);
  }
  const next: CompanyInstructions = {
    companyId,
    instructions,
    adhdMode: patch.adhdMode === undefined ? previous.adhdMode : patch.adhdMode,
    updatedAt: new Date().toISOString(),
    updatedByUserId: userId,
  };
  const dir = companyDir(companyId);
  if (previous.updatedAt) {
    // Keep earlier versions so a bad edit can be undone by hand.
    const historyDir = path.join(dir, "history");
    await writeAtomic(path.join(historyDir, `${previous.updatedAt.replace(/[:.]/g, "-")}.json`), `${JSON.stringify(previous, null, 2)}\n`);
    const old = (await fs.readdir(historyDir).catch(() => [] as string[])).filter(name => name.endsWith(".json")).sort();
    for (const name of old.slice(0, Math.max(0, old.length - HISTORY_LIMIT))) {
      await fs.rm(path.join(historyDir, name), { force: true });
    }
  }
  await writeAtomic(path.join(dir, "settings.json"), `${JSON.stringify(next, null, 2)}\n`);
  return { previous, next };
}

/** The text every agent reads ahead of its own instructions, or "" when nothing is set. */
export function composeCompanyInstructionsLayer(settings: Pick<CompanyInstructions, "instructions" | "adhdMode">) {
  const parts: string[] = [];
  const text = settings.instructions.trim();
  if (text) parts.push(text);
  if (settings.adhdMode) {
    parts.push([
      "## How to write to people",
      "",
      "Everything you write for a person (comments, replies, summaries, questions) follows these rules:",
      "",
      ...ADHD_MODE_RULES.map((rule, i) => `${i + 1}. ${rule}`),
    ].join("\n"));
  }
  if (!parts.length) return "";
  return [
    "<!-- company-instructions:start -->",
    "# Company instructions",
    "",
    "Set in Settings > Instructions. Every agent in this company reads these first; your own instructions follow.",
    "",
    parts.join("\n\n"),
    "<!-- company-instructions:end -->",
    "",
    "",
  ].join("\n");
}

export async function companyInstructionsLayer(companyId: string) {
  return composeCompanyInstructionsLayer(await readCompanyInstructions(companyId));
}

/** Prepends the company layer to an agent's entry file content for a run. */
export async function withCompanyInstructions(companyId: string, entryContent: string) {
  const layer = await companyInstructionsLayer(companyId).catch(() => "");
  return layer ? `${layer}${entryContent}` : entryContent;
}

import type { Db } from "@paperclipai/db";
import { redactSensitiveText } from "../redaction.js";
import { createRunSecretRedactionRegistry, redactRegisteredSecretValues } from "./run-secret-redaction.js";

/**
 * Credential-shaped text check for title writes that have no agent run, such
 * as tasks created from inbound messages or headless batch APIs.
 */
export function credentialSafeTaskTitle(title: string): string {
  return redactSensitiveText(title);
}

/**
 * Task titles never hold secret values. Every title write passes through here,
 * so readers such as live notifications can show the stored title without
 * re-checking it against the task's run history on each delivery.
 *
 * The title is checked against credential-shaped text and against the secret
 * values registered by the writing run and by every run of the task.
 */
export async function secretSafeTaskTitle(
  db: Db,
  input: {
    companyId: string;
    title: string;
    issueId?: string | null;
    runIds?: ReadonlyArray<string | null | undefined>;
  },
): Promise<string> {
  const registry = createRunSecretRedactionRegistry(db);
  const runIds = [...new Set((input.runIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
  const valueLists = await Promise.all([
    ...runIds.map((runId) => registry.redactionValuesForRun(input.companyId, runId)),
    ...(input.issueId ? [registry.redactionValuesForIssue(input.companyId, input.issueId)] : []),
  ]);
  const values = [...new Set(valueLists.flat())].sort((left, right) => right.length - left.length);
  return credentialSafeTaskTitle(redactRegisteredSecretValues(input.title, values));
}

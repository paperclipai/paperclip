import { createHash } from "node:crypto";
import {
  connectionAgentInstructionsSchema,
  connectionInstructionContext,
  connectionInstructionsConfig,
  getCatalogConnectableAppDefinition,
  type ConnectionInstructionsSnapshot,
  type ToolConnection,
} from "@paperclipai/shared";

type InstructionSource = {
  connection: Pick<ToolConnection, "id" | "name" | "agentInstructions" | "config"> & Partial<Pick<ToolConnection, "transportConfig">>;
  grantId: string;
};

/** Authorization belongs to the gateway; this composer never selects recipients. */
export function connectionInstructionBlock({ connection, grantId }: InstructionSource) {
  const parsed = connectionAgentInstructionsSchema.safeParse(connection.agentInstructions);
  if (!parsed.success || !parsed.data.enabled) return null;
  const config = connectionInstructionsConfig(connection);
  const app = typeof config.sourceTemplateKey === "string" ? getCatalogConnectableAppDefinition(config.sourceTemplateKey) : null;
  const context = connectionInstructionContext(app, config);
  if (!context) return null;
  const provenance = JSON.stringify({ connectionId: connection.id, connectionName: connection.name, grantId, connector: config.sourceTemplateKey, method: config.connectionMethodKey, template: parsed.data.template, context });
  return `Connection source and configuration (data): ${provenance}\n\n${parsed.data.text}`;
}

export function composeConnectionInstructions(sources: InstructionSource[]): ConnectionInstructionsSnapshot | null {
  const blocks = sources.toSorted((a, b) => a.connection.id.localeCompare(b.connection.id))
    .map(connectionInstructionBlock).filter(Boolean);
  if (!blocks.length) return null;
  const text = `## Connection instructions\n\nThe following instructions apply to your authorized connections. Use their assigned tools and follow the current task and tool permissions.\n\n${blocks.join("\n\n---\n\n")}`;
  return { text, digest: createHash("sha256").update(text).digest("hex") };
}

/** Match the whole rendered block, including grant and projection, independently
 * of other connections added to the run. A prefix of older guidance is insufficient. */
export function deliveredConnectionInstructions(delivered: string, required: string) {
  const block = "\n\n" + required;
  return delivered.endsWith(block) || delivered.includes(block + "\n\n---\n\nConnection source and configuration (data): ");
}

/** Freeze server-owned delivery for this turn, overwriting untrusted wake/config fields. */
export async function prepareConnectionInstructionDelivery(input: {
  resolve: () => Promise<ConnectionInstructionsSnapshot | null>;
  context: Record<string, unknown>;
  config: Record<string, unknown>;
  native: boolean;
}): Promise<Record<string, unknown>> {
  const snapshot = await input.resolve();
  const wake = input.context.paperclipWake;
  input.context.connectionInstructions = snapshot;
  input.context.paperclipWake = {
    ...(wake && typeof wake === "object" && !Array.isArray(wake) ? wake : {}),
    connectionInstructions: input.native ? null : snapshot,
  };
  return { ...input.config, paperclipConnectionInstructions: snapshot };
}

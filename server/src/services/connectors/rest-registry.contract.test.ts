import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../tool-catalog-hash.js";
import { REST_CONNECTORS } from "./rest-registry.js";

const VALID_RISKS = new Set(["read", "write", "destructive"]);
const DESTRUCTIVE_NAME_PATTERN = /(^|_)(delete|remove|destroy|drop|purge|mutate)(_|$)/i;

// Existing tools whose names contain a destructive-looking verb but are reviewed as
// non-destructive (CDN cache invalidation rather than deleting primary data).
const NON_DESTRUCTIVE_NAME_ALLOWLIST = new Set<string>([
  "bunny_net_purge_pull_zone_cache",
  "bunny_net_purge_url",
]);

describe("REST_CONNECTORS contract", () => {
  it("registers unique sourceTemplateKeys with valid tool schemas and risk/annotation parity", () => {
    const seenTemplates = new Set<string>();
    const unexpectedNonDestructive: string[] = [];
    const matchedAllowlist = new Set<string>();

    for (const connector of REST_CONNECTORS) {
      expect(seenTemplates.has(connector.sourceTemplateKey), `duplicate sourceTemplateKey: ${connector.sourceTemplateKey}`).toBe(false);
      seenTemplates.add(connector.sourceTemplateKey);
      expect(connector.tools.length, `${connector.sourceTemplateKey} must export at least one tool`).toBeGreaterThan(0);

      const seenTools = new Set<string>();
      for (const tool of connector.tools) {
        expect(tool.name.trim().length, `${connector.sourceTemplateKey} has empty tool name`).toBeGreaterThan(0);
        expect(seenTools.has(tool.name), `${connector.sourceTemplateKey} has duplicate tool ${tool.name}`).toBe(false);
        seenTools.add(tool.name);

        expect(typeof tool.description === "string" && tool.description.trim().length > 0, `${connector.sourceTemplateKey}:${tool.name} missing description`).toBe(true);
        const hasObjectSchema = tool.inputSchema?.type === "object"
          || Array.isArray(tool.inputSchema?.oneOf)
          || Array.isArray(tool.inputSchema?.anyOf);
        expect(hasObjectSchema, `${connector.sourceTemplateKey}:${tool.name} inputSchema must declare type=object, oneOf, or anyOf`).toBe(true);

        const risk = connector.risk(tool.name);
        expect(VALID_RISKS.has(risk), `${connector.sourceTemplateKey}:${tool.name} invalid risk ${String(risk)}`).toBe(true);

        if (tool.annotations?.readOnlyHint === true) {
          expect(risk, `${connector.sourceTemplateKey}:${tool.name} readOnlyHint=true must have risk=read`).toBe("read");
        }
        if (tool.annotations?.destructiveHint === true) {
          expect(risk, `${connector.sourceTemplateKey}:${tool.name} destructiveHint=true must have risk=destructive`).toBe("destructive");
        }

        if (DESTRUCTIVE_NAME_PATTERN.test(tool.name) && risk !== "destructive") {
          if (NON_DESTRUCTIVE_NAME_ALLOWLIST.has(tool.name)) {
            matchedAllowlist.add(tool.name);
          } else {
            unexpectedNonDestructive.push(`${connector.sourceTemplateKey}:${tool.name} (risk=${risk})`);
          }
        }

        const versionHash = descriptorHash(tool, risk);
        const schemaHash = stableHash(tool.inputSchema ?? {});
        expect(
          connector.isCurrent({ toolName: tool.name, versionHash, schemaHash, riskLevel: risk }),
          `${connector.sourceTemplateKey}:${tool.name} isCurrent must accept canonical catalog entry`,
        ).toBe(true);
        expect(
          connector.isCurrent({ toolName: tool.name, versionHash: "stale-hash", schemaHash, riskLevel: risk }),
          `${connector.sourceTemplateKey}:${tool.name} isCurrent must reject stale versionHash`,
        ).toBe(false);
      }
    }

    expect(unexpectedNonDestructive, "destructive-sounding tools must be classified destructive or explicitly justified").toEqual([]);
    const staleAllowlist = [...NON_DESTRUCTIVE_NAME_ALLOWLIST].filter((name) => !matchedAllowlist.has(name));
    expect(staleAllowlist, "remove stale NON_DESTRUCTIVE_NAME_ALLOWLIST entries").toEqual([]);
  });
});

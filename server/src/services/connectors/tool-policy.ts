import { REST_CONNECTORS } from "./rest-registry.js";
import { getConnectableAppDefinition, reviewedToolRisk, type ToolRiskLevel } from "@paperclipai/shared";
import { NATIVE_PROVIDER_CATALOGS } from "../native-provider-catalogs.js";
import { classifyRailwayToolRisk, isRailwayEndpoint, normalizeRailwayToolName, RAILWAY_HOSTED_LOG_TOOL } from "../railway.js";
import { braintrustRisk } from "./braintrust/risk.js";
import { enterpretRisk } from "./enterpret/risk.js";
import { okaraRisk } from "./okara/risk.js";

interface ToolDescriptor {
  name: string;
  annotations?: Record<string, unknown>;
}

interface ConnectionIdentity {
  transport: string;
  config: Record<string, unknown>;
}

// Returns the former Paperclip classification for a reviewed correction.
// Catalog publication still verifies that the provider descriptor is identical.
type PreviousRiskForRefresh = (name: string, risk: ToolRiskLevel) => ToolRiskLevel | undefined;

interface ReviewedToolPolicy {
  sourceTemplateKey: string;
  classifyRisk?: (tool: ToolDescriptor) => ToolRiskLevel | null;
  quarantineNewEntries: boolean;
  quarantineInitialDiscovery?: boolean;
  matchesConnection?: (connection: ConnectionIdentity) => boolean;
  matchesEndpoint?: (connection: ConnectionIdentity) => boolean;
  previousRiskForRefresh?: PreviousRiskForRefresh;
}

// Provider selection belongs here; authorization, catalog transitions, and
// operator-selected action policies remain owned by the shared tool service.
const reviewedPolicies: ReviewedToolPolicy[] = [
  ...REST_CONNECTORS.map(connector => ({
    sourceTemplateKey: connector.sourceTemplateKey,
    quarantineNewEntries: true,
    classifyRisk: (tool: ToolDescriptor) => connector.tools.some(candidate => candidate.name === tool.name) ? connector.risk(tool.name) : null,
    matchesConnection: connector.matches,
  })),
  {
    sourceTemplateKey: "railway",
    quarantineNewEntries: true,
    classifyRisk: classifyRailwayToolRisk,
    previousRiskForRefresh: (name, risk) =>
      risk === "read" && normalizeRailwayToolName(name) === RAILWAY_HOSTED_LOG_TOOL ? "write" : undefined,
    matchesConnection: connection => isRailwayEndpoint(connection.config.url),
    // A custom connection to the exact reviewed endpoint gets the same risk
    // review and drift handling, without enabling the native API bridge.
    matchesEndpoint: connection => isRailwayEndpoint(connection.config.url),
  },
  // Native REST providers (Daytona, Unikraft) classify from their generated contract.
  ...NATIVE_PROVIDER_CATALOGS.map((provider): ReviewedToolPolicy => ({
    sourceTemplateKey: provider.slug,
    quarantineNewEntries: true,
    classifyRisk: tool => provider.risk(tool.name),
    matchesConnection: provider.isConnection,
  })),
  { sourceTemplateKey: "enterpret", quarantineNewEntries: true, classifyRisk: enterpretRisk },
  { sourceTemplateKey: "braintrust", quarantineNewEntries: true, classifyRisk: braintrustRisk },
  { sourceTemplateKey: "okara", quarantineNewEntries: true, classifyRisk: okaraRisk },
];

/**
 * A reviewed tool list declared in the connector's own definition. This is
 * how a connector without provider code (including one a plugin provides)
 * gets the same reviewed risk wherever its definition is installed.
 */
function declaredPolicy(sourceTemplateKey: string | null | undefined): ReviewedToolPolicy | null {
  if (!sourceTemplateKey) return null;
  const app = getConnectableAppDefinition(sourceTemplateKey);
  const review = app?.reviewedTools;
  if (!review) return null;
  const quarantineNewEntries = review.quarantineNewEntries ?? false;
  const hasReviewedTools =
    (review.read?.length ?? 0) > 0 ||
    (review.write?.length ?? 0) > 0 ||
    (review.destructive?.length ?? 0) > 0;
  return {
    sourceTemplateKey,
    quarantineNewEntries,
    quarantineInitialDiscovery: quarantineNewEntries && !hasReviewedTools,
    classifyRisk: tool => reviewedToolRisk(review, tool),
  };
}

const bySource = new Map(reviewedPolicies.map(policy => [policy.sourceTemplateKey, policy]));

export function connectorToolPolicy(sourceTemplateKey?: string | null, connection?: ConnectionIdentity): {
  sourceTemplateKey: string | null;
  classifyRisk?: (tool: ToolDescriptor) => ToolRiskLevel | null;
  quarantineNewEntries: boolean;
  quarantineInitialDiscovery: boolean;
  previousRiskForRefresh?: PreviousRiskForRefresh;
} {
  const endpointPolicy = connection && reviewedPolicies.find(candidate => candidate.matchesEndpoint?.(connection));
  const sourcePolicy = bySource.get(sourceTemplateKey ?? "");
  const declared = declaredPolicy(sourceTemplateKey);
  if (!endpointPolicy && sourcePolicy && declared) {
    // An app can pair a reviewed REST adapter with other methods (such as a
    // hosted MCP server) whose tools only its declared review lists. The
    // adapter classifies its own tools; the declared review covers the rest,
    // and connections the adapter does not serve keep the declared quarantine.
    const servesConnection = !connection || !sourcePolicy.matchesConnection || sourcePolicy.matchesConnection(connection);
    return {
      sourceTemplateKey: sourcePolicy.sourceTemplateKey,
      classifyRisk: tool => sourcePolicy.classifyRisk?.(tool) ?? declared.classifyRisk?.(tool) ?? null,
      quarantineNewEntries: servesConnection ? sourcePolicy.quarantineNewEntries : declared.quarantineNewEntries,
      quarantineInitialDiscovery: servesConnection
        ? Boolean(sourcePolicy.quarantineInitialDiscovery)
        : Boolean(declared.quarantineInitialDiscovery),
    };
  }
  const policy = endpointPolicy || sourcePolicy || declared;
  const matchesConnection = !connection || !policy?.matchesConnection || policy.matchesConnection(connection);
  return {
    sourceTemplateKey: policy?.sourceTemplateKey ?? sourceTemplateKey ?? null,
    classifyRisk: policy?.classifyRisk,
    previousRiskForRefresh: endpointPolicy?.previousRiskForRefresh,
    // Initial setup declares this default before discovery. Subsequent
    // refresh/reconnect preserves it only for the reviewed connection identity.
    quarantineNewEntries: Boolean(policy?.quarantineNewEntries && matchesConnection),
    quarantineInitialDiscovery: Boolean(policy?.quarantineInitialDiscovery && matchesConnection),
  };
}

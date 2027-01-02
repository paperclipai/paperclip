import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SHIPPO_API_URL = "https://api.goshippo.com";
export const SHIPPO_METHOD = "rest-api-key";

export interface ShippoToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  inputSchema: Record<string, unknown>;
}

const OBJECT_ID_SCHEMA = {
  type: "string",
  pattern: "^[a-fA-F0-9]{32}$",
  description: "32-character hexadecimal Shippo object_id.",
};

export const SHIPPO_TOOLS: readonly ShippoToolDefinition[] = [
  {
    name: "shippo_list_addresses",
    title: "List Shippo addresses",
    description: "List saved shipping addresses in the connected Shippo account.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        results: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "shippo_get_address",
    title: "Get Shippo address",
    description: "Fetch full details and validation results for a single Shippo address by object_id.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["addressId"],
      properties: {
        addressId: OBJECT_ID_SCHEMA,
      },
    },
  },
  {
    name: "shippo_list_shipments",
    title: "List Shippo shipments",
    description: "List shipments created in the connected Shippo account, including status and available rate counts.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        results: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "shippo_list_transactions",
    title: "List Shippo shipping labels",
    description: "List purchased shipping label transactions, tracking numbers, and label URLs.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        results: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "shippo_list_carrier_accounts",
    title: "List Shippo carrier accounts",
    description: "List carrier accounts connected to Shippo, optionally filtered by carrier token (e.g. usps, ups, fedex).",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        carrier: {
          type: "string",
          pattern: "^[a-z0-9_-]{2,64}$",
          description: "Optional Shippo carrier token filter (e.g. usps, ups, fedex, dhl_express).",
        },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        results: { type: "integer", minimum: 1, maximum: 100, description: "Items per page (default 25, max 100)." },
      },
    },
  },
  {
    name: "shippo_get_tracking_status",
    title: "Get Shippo package tracking status",
    description: "Look up live carrier tracking status and recent scan events for a carrier and tracking number.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["carrier", "trackingNumber"],
      properties: {
        carrier: {
          type: "string",
          pattern: "^[a-z0-9_-]{2,64}$",
          description: "Shippo carrier token (e.g. usps, ups, fedex, shippo).",
        },
        trackingNumber: {
          type: "string",
          pattern: "^[A-Za-z0-9_-]{3,128}$",
          description: "Carrier tracking number.",
        },
      },
    },
  },
  {
    name: "shippo_create_address",
    title: "Create Shippo address",
    description: "Create and optionally validate a new shipping address in Shippo.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "street1", "city", "state", "zip", "country"],
      properties: {
        name: { type: "string", minLength: 1, description: "Recipient or sender full name." },
        company: { type: "string", minLength: 1, description: "Optional company name." },
        street1: { type: "string", minLength: 1, description: "Primary street address line." },
        street2: { type: "string", minLength: 1, description: "Optional suite, unit, or apartment line." },
        city: { type: "string", minLength: 1, description: "City name." },
        state: { type: "string", minLength: 1, description: "State or province code." },
        zip: { type: "string", minLength: 1, description: "Postal or ZIP code." },
        country: { type: "string", pattern: "^[A-Z]{2}$", description: "ISO-3166-1 alpha-2 country code (e.g. US)." },
        phone: { type: "string", minLength: 1, description: "Optional contact phone number." },
        email: { type: "string", minLength: 1, description: "Optional contact email address." },
        isResidential: { type: "boolean", description: "Whether the address is residential." },
        validate: { type: "boolean", description: "Whether to run Shippo address validation on creation." },
        metadata: { type: "string", description: "Optional metadata string stored with the address." },
      },
    },
  },
  {
    name: "shippo_create_shipment",
    title: "Create Shippo shipment",
    description: "Create a Shippo shipment to obtain live carrier shipping rates between two addresses.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["addressFrom", "addressTo", "parcels"],
      properties: {
        addressFrom: { ...OBJECT_ID_SCHEMA, description: "32-character hex Shippo object_id of the origin address." },
        addressTo: { ...OBJECT_ID_SCHEMA, description: "32-character hex Shippo object_id of the destination address." },
        parcels: {
          type: "array",
          minItems: 1,
          maxItems: 25,
          description: "Array of 32-character hex parcel object_ids or inline parcel dimension objects.",
          items: {
            oneOf: [
              OBJECT_ID_SCHEMA,
              {
                type: "object",
                additionalProperties: false,
                required: ["length", "width", "height", "distanceUnit", "weight", "massUnit"],
                properties: {
                  length: { type: "number", exclusiveMinimum: 0 },
                  width: { type: "number", exclusiveMinimum: 0 },
                  height: { type: "number", exclusiveMinimum: 0 },
                  distanceUnit: { type: "string", enum: ["cm", "in", "ft", "mm", "m", "yd"] },
                  weight: { type: "number", exclusiveMinimum: 0 },
                  massUnit: { type: "string", enum: ["g", "oz", "lb", "kg"] },
                },
              },
            ],
          },
        },
        async: { type: "boolean", description: "Set false (default) to wait for rates synchronously." },
        metadata: { type: "string", description: "Optional metadata string stored with the shipment." },
      },
    },
  },
] as const;

const SHIPPO_OPERATIONS = [
  ...SHIPPO_TOOLS,
];

export const SHIPPO_CATALOG_TOOLS = SHIPPO_OPERATIONS.map(({ name, title, description, riskLevel, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: riskLevel === "read",
    destructiveHint: false,
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, ShippoToolDefinition>(SHIPPO_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" | "write" }>(
  SHIPPO_CATALOG_TOOLS.map((t) => {
    const riskLevel = TOOL_BY_NAME.get(t.name)!.riskLevel;
    return [
      t.name,
      {
        schemaHash: stableHash(t.inputSchema),
        versionHash: descriptorHash(t, riskLevel),
        riskLevel,
      },
    ];
  }),
);

export function shippoRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isShippoConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "shippo" &&
    connection.config.connectionMethodKey === SHIPPO_METHOD &&
    (connection.config.url === SHIPPO_API_URL || connection.config.url === `${SHIPPO_API_URL}/`)
  );
}

export function isCurrentShippoCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = HASH_BY_NAME.get(entry.toolName);
  if (!current) return false;
  return (
    entry.riskLevel === current.riskLevel &&
    entry.schemaHash === current.schemaHash &&
    entry.versionHash === current.versionHash
  );
}

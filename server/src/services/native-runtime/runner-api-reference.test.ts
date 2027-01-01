import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { runnerApiCatalog, searchRunnerApi } from "./runner-api-catalog.js";
import { assertRunnerApiDispatchable, runnerApiCallExample, validateRunnerApiCall } from "./runner-api-client.js";

describe("runner API skill reference enrichment", () => {
  it("explains how to resolve display keys for task list filters", () => {
    const operationId = "GET /api/companies/{companyId}/issues";
    const description = searchRunnerApi({ query: operationId, limit: 1 }).results[0]?.skillReference?.description;
    expect.soft(description).toContain("?channel=");
    expect.soft(description).toContain("?kvLabel=");
    expect(description).toMatch(/ids.*parentIds.*100 comma-separated.*UUIDs/);
    expect(description).toMatch(/view=index.*view=rows.*without attention/);
    expect(description).toContain("GET /api/issues/{id}");
    expect(description).toContain("data.id");
  });

  it("tells agents that the issue count route requires the blocked attention filter", () => {
    const operationId = "GET /api/companies/{companyId}/issues/count";
    const match = searchRunnerApi({ query: "count issues", limit: 10 }).results
      .find((entry) => entry.operationId === operationId);
    expect(match?.skillReference?.description).toContain("`?attention=blocked` is required");
    expect(match?.skillReference?.description).toContain("rejects `?limit=` and `?offset=`");
    expect(match?.skillReference?.description).toContain("page through `GET /api/companies/:companyId/issues`");
  });

  it("exposes full OpenAPI requestBody schemas and skillReference examples for headless structured coordination routes", () => {
    const kvLabelsOp = searchRunnerApi({
      query: "PATCH /api/issues/{id}/kv-labels",
      limit: 5,
    }).results.find((entry) => entry.operationId === "PATCH /api/issues/{id}/kv-labels");
    expect(kvLabelsOp).toBeDefined();
    const kvBodySchema =
      kvLabelsOp?.requestBody?.content?.["application/json"]?.schema;
    expect(kvBodySchema?.properties).toMatchObject({
      set: expect.any(Object),
      unset: expect.any(Object),
      if: expect.any(Object),
    });
    expect(kvLabelsOp?.skillReference?.examples?.length).toBeGreaterThan(0);

    for (const opId of [
      "POST /api/companies/{companyId}/channels/posts",
      "POST /api/companies/{companyId}/schemas",
      "POST /api/companies/{companyId}/issues/batch",
    ]) {
      const op = searchRunnerApi({ query: opId, limit: 5 }).results.find(
        (entry) => entry.operationId === opId,
      );
      expect(op, opId).toBeDefined();
      expect(
        op?.requestBody?.content?.["application/json"]?.schema?.type,
        opId,
      ).toBe("object");
      expect(op?.skillReference?.examples?.length, opId).toBeGreaterThan(0);
    }

    const listIssuesOp = searchRunnerApi({
      query: "GET /api/companies/{companyId}/issues",
      limit: 5,
    }).results.find(
      (entry) => entry.operationId === "GET /api/companies/{companyId}/issues",
    );
    const paramNames = (listIssuesOp?.parameters ?? []).map((p) => p.name);
    expect(paramNames).toEqual(expect.arrayContaining(["channel", "kvLabel"]));
  });
});

const AjvCtor = ((Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv) as unknown as new (options: object) => { validate(schema: unknown, data: unknown): boolean; errorsText(): string };

const context = {
  companyId: "company-a",
  issueId: "issue-a",
  issueIdentifier: "API-1",
  runId: "run-a",
  workMode: "standard",
};

describe("runner API request schemas", () => {
  it("advertises the version guard only for status-only backlog promotion", () => {
    const operationId = "PATCH /api/issues/{id}";
    const operation = searchRunnerApi({ query: operationId }).results.find(result => result.operationId === operationId);
    const schema = operation?.requestBody?.content?.["application/json"]?.schema;
    expect(schema).toBeDefined();
    const ajv = new AjvCtor({ strict: false, validateFormats: false });
    const jsonSchema = jsonSchemaFromOpenApi(schema);
    const validate = (body: unknown) => ajv.validate(jsonSchema, body);

    expect(validate({ status: "done", expectedStatusVersion: 2 })).toBe(false);
    expect(validate({ expectedStatusVersion: 0 })).toBe(false);
    expect(validate({ status: "todo", expectedStatusVersion: 0, comment: "Start" })).toBe(false);
    expect(validate({ status: "todo", expectedStatusVersion: -1 })).toBe(false);
    expect(validate({ status: "todo", expectedStatusVersion: 0 })).toBe(true);
    expect(validate({ status: "todo" })).toBe(true);
    expect(validate({ status: "done", comment: "Completed" })).toBe(true);
  });
  it("gives every write that requires a body an example its request schema accepts", () => {
    const ajv = new AjvCtor({ strict: false, validateFormats: false, allErrors: true });
    const rejected: string[] = [];
    let checked = 0;
    for (const operation of runnerApiCatalog()) {
      const schema = operation.requestBody?.content?.["application/json"]?.schema;
      if (!operation.requestBody?.required || !schema || operation.transport !== "rest") continue;
      checked++;
      const example = JSON.parse(runnerApiCallExample(operation, {}));
      const { input } = validateRunnerApiCall(example, { ...context, workMode: operation.allowedModes[0] ?? "standard" });
      assertRunnerApiDispatchable(operation, input, example);
      if (!ajv.validate(jsonSchemaFromOpenApi(schema), example.body)) rejected.push(`${operation.operationId}: ${ajv.errorsText()}`);
    }
    expect(checked).toBeGreaterThan(200);
    expect(rejected).toEqual([]);
  });
});

/** OpenAPI 3.0 schema keywords as JSON Schema, so Ajv can check them. */
function jsonSchemaFromOpenApi(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonSchemaFromOpenApi);
  if (!value || typeof value !== "object") return value;
  // Values the model must supply itself (ids, secrets, codes, evidence) appear as
  // placeholders, so their text constraints are not checked; structure is.
  // The schemas come from Zod, whose unions take the first match: anyOf, not oneOf.
  const { nullable, exclusiveMinimum, exclusiveMaximum, minimum, maximum, pattern: _pattern, minLength: _minLength, oneOf, ...rest } = value as Record<string, unknown>;
  const schema: Record<string, unknown> = Object.fromEntries(Object.entries(rest).map(([key, entry]) => [key, jsonSchemaFromOpenApi(entry)]));
  if (oneOf) schema.anyOf = jsonSchemaFromOpenApi(oneOf);
  if (exclusiveMinimum === true) schema.exclusiveMinimum = minimum; else if (minimum !== undefined) schema.minimum = minimum;
  if (typeof exclusiveMinimum === "number") schema.exclusiveMinimum = exclusiveMinimum;
  if (exclusiveMaximum === true) schema.exclusiveMaximum = maximum; else if (maximum !== undefined) schema.maximum = maximum;
  if (typeof exclusiveMaximum === "number") schema.exclusiveMaximum = exclusiveMaximum;
  if (nullable === true && typeof schema.type === "string") schema.type = [schema.type, "null"];
  return schema;
}

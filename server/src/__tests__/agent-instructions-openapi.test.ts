import { expect, it } from "vitest";
import { buildOpenApiSpec } from "../routes/openapi.js";

it("excludes creation-only instruction bundles from the PATCH request", () => {
  const spec = buildOpenApiSpec() as any;
  const patch = spec.paths["/api/agents/{id}"].patch.requestBody.content["application/json"].schema;
  expect(patch.properties).not.toHaveProperty("instructionsBundle");
  expect(patch.properties).toHaveProperty("runner");
  expect(patch.properties).toHaveProperty("desiredSkills");
  const create = spec.paths["/api/companies/{companyId}/agents"].post.requestBody.content["application/json"].schema;
  expect(create.properties).toHaveProperty("instructionsBundle");
  const save = spec.paths["/api/agents/{id}/instructions-bundle/file"].put.requestBody.content["application/json"].schema;
  expect(save.properties).toHaveProperty("baseRevisionId");
  expect(save.properties).toHaveProperty("content");
});

import { expect, it } from "vitest";
import { BUILT_IN_COMPANY_SCHEMAS } from "./schemas.js";

it("keeps standalone Runner built-in issue schemas synchronized with shared", async () => {
  const runnerBuiltInsUrl = new URL(
    "../../../paperclip-runner/src/protocol-actions/built-in-issue-schemas.ts",
    import.meta.url,
  );
  const { BUILT_IN_ISSUE_SCHEMAS } = (await import(runnerBuiltInsUrl.href)) as {
    BUILT_IN_ISSUE_SCHEMAS: Record<string, unknown>;
  };
  const sharedEntries = Object.fromEntries(
    BUILT_IN_COMPANY_SCHEMAS.map((entry) => [entry.ref, entry.jsonSchema]),
  );
  expect(BUILT_IN_ISSUE_SCHEMAS).toEqual(sharedEntries);
});

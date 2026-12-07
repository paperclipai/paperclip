import { expect, it } from "vitest";
import { onboardingModels } from "./onboarding-models.js";

it("leaves deployments without preferences on their normal adapter defaults", () => {
  expect(onboardingModels({})).toEqual({});
});
it("reads fresh deployment preferences without provider or plan policy in Core", () => {
  const env = { PAPERCLIP_ONBOARDING_MODELS: '{"example_local":["preferred","backup","preferred"]}' };
  expect(onboardingModels(env)).toEqual({ example_local: ["preferred", "backup"] });
  env.PAPERCLIP_ONBOARDING_MODELS = '{"example_local":["replacement"]}';
  expect(onboardingModels(env)).toEqual({ example_local: ["replacement"] });
});
it.each(["null", "[]", "invalid", '{"adapter":[]}', '{"adapter":[1]}', '{"adapter":["https://private.example"]}',
  '{"adapter":["one","two","three","four"]}', " ".repeat(8193)])("rejects malformed or unbounded preferences %#", raw => {
  expect(onboardingModels({ PAPERCLIP_ONBOARDING_MODELS: raw })).toEqual({});
});

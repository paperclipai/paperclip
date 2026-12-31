import { ARCHETYPES_1_TO_4 } from "./archetypes-1-to-4";
import { ARCHETYPES_5_TO_8 } from "./archetypes-5-to-8";
import { ARCHETYPES_9_TO_12 } from "./archetypes-9-to-12";
import { BEFORE_UNGUIDED_BASELINE } from "./before-baseline";
import type { DecisionViewArchetype } from "./types";

export { BEFORE_UNGUIDED_BASELINE };
export type { DecisionViewArchetype };

export const ALL_DECISION_VIEW_ARCHETYPES: DecisionViewArchetype[] = [
  ...ARCHETYPES_1_TO_4,
  ...ARCHETYPES_5_TO_8,
  ...ARCHETYPES_9_TO_12,
];

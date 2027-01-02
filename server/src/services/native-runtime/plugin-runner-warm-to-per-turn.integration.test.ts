// test-budget:allow-standalone-db: the shared suite controls real Runner processes and runs in the native-runner lane on every PR; its remaining cases are nightly.
import { registerPluginRunnerEvictionSuite } from "../../__tests__/helpers/plugin-runner-eviction.js";

registerPluginRunnerEvictionSuite("claude", "retired", ["warm", "per_turn"], ["cached"]);
registerPluginRunnerEvictionSuite("claude", "retired", ["per_turn", "per_turn"], ["cached"]);

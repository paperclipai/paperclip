import { registerPluginRunnerEvictionSuite } from "../../__tests__/helpers/plugin-runner-eviction.js";

registerPluginRunnerEvictionSuite("claude", "retired", ["warm", "per_turn"]);
registerPluginRunnerEvictionSuite("claude", "retired", ["per_turn", "per_turn"]);

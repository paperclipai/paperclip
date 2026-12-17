import { registerPluginRunnerEvictionSuite } from "../../__tests__/helpers/plugin-runner-eviction.js";

registerPluginRunnerEvictionSuite("claude", "retired");
registerPluginRunnerEvictionSuite("claude", "retired", ["warm", "per_turn"], ["detached", "missing state"]);
registerPluginRunnerEvictionSuite("claude", "retired", ["per_turn", "per_turn"], ["cached", "missing state"]);

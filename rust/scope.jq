# ADR-002/003/009 scope filter over rust/plan.json units
def in_scope_pkg: test("^(paperclipai|@paperclipai/(server|shared|db|adapter-utils|adapter-[a-z-]+|hermes-paperclip-adapter|paperclip-runner|plugin-sdk|skills-catalog|teams-catalog))$");
def out_path: test("(^|/)(scripts|devtools|test-fixtures|__tests__|fixtures)/|\\.test-support\\.|\\.harness\\.|/live/scenario-|/mock-core/|/src/ui/|/src/react/|/browser/");
.units[] | select((.package|in_scope_pkg) and (.id|out_path|not) and .status != "keep")

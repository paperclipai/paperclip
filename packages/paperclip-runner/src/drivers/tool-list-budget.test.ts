import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
  antigravityBridgeToolListBudget,
  applyToolListBudget,
  estimateToolListBytes,
  type BudgetableToolDefinition,
} from "./tool-list-budget.js";

function makeTool(name: string, descriptionBytes = 400): BudgetableToolDefinition {
  return {
    name,
    description: `${name}: ${"x".repeat(descriptionBytes)}`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
    },
  };
}

describe("applyToolListBudget", () => {
  it("keeps search_skills and load_skill in Tier 1 ahead of Tier 2 and Tier 3 tools when budget is tight", () => {
    const tools: BudgetableToolDefinition[] = [
      makeTool("paperclip_finish", 500),
      makeTool("paperclip_block", 500),
      makeTool("connections_search", 500),
      // Many Tier 2 first-party tools listed BEFORE search_skills and load_skill
      makeTool("list_people", 1_500),
      makeTool("list_task_documents", 1_500),
      makeTool("read_task_document", 1_500),
      makeTool("write_task_document", 1_500),
      makeTool("download_artifact", 1_500),
      makeTool("generate_image", 1_500),
      // External MCP connector tools (Tier 3)
      makeTool("mcp_linear_list_issues", 1_500),
      makeTool("mcp_github_search_code", 1_500),
      // Skill discovery tools placed late in the input catalog
      makeTool("search_skills", 500),
      makeTool("load_skill", 500),
    ];

    const tier0And1 = tools.filter((t) =>
      ["paperclip_finish", "paperclip_block", "connections_search", "search_skills", "load_skill"].includes(t.name),
    );
    const tightBudget = {
      maxBytes: estimateToolListBytes(tier0And1, ANTIGRAVITY_MCP_TOOL_LIST_BUDGET.perToolOverheadBytes) + 200,
      perToolOverheadBytes: ANTIGRAVITY_MCP_TOOL_LIST_BUDGET.perToolOverheadBytes,
    };

    const kept = applyToolListBudget(tools, tightBudget, (name) => name);
    const keptNames = kept.map((t) => t.name);

    expect(keptNames).toContain("paperclip_finish");
    expect(keptNames).toContain("paperclip_block");
    expect(keptNames).toContain("connections_search");
    expect(keptNames).toContain("search_skills");
    expect(keptNames).toContain("load_skill");
    // Tier 2 / Tier 3 tools must be evicted before Tier 1 search_skills / load_skill
    expect(keptNames).not.toContain("generate_image");
    expect(keptNames).not.toContain("mcp_linear_list_issues");
  });

  it("preserves search_skills and load_skill under Antigravity budget with multiple external MCP servers attached", () => {
    const budget = antigravityBridgeToolListBudget(4); // floors at 20,000 bytes
    const tools: BudgetableToolDefinition[] = [
      makeTool("paperclip_finish", 400),
      makeTool("paperclip_block", 400),
      // Fill with Tier 2 and Tier 3 tools that exceed 20 KB
      ...Array.from({ length: 12 }, (_, index) => makeTool(`mcp_ext_tool_${index}`, 1_600)),
      makeTool("list_people", 1_600),
      makeTool("generate_image", 1_600),
      makeTool("search_skills", 400),
      makeTool("load_skill", 400),
    ];

    const kept = applyToolListBudget(tools, budget, (name) => name);
    const keptNames = kept.map((t) => t.name);

    expect(keptNames).toContain("search_skills");
    expect(keptNames).toContain("load_skill");
    expect(estimateToolListBytes(kept, budget.perToolOverheadBytes)).toBeLessThanOrEqual(budget.maxBytes);
  });
});

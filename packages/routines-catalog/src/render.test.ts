import { describe, expect, it } from "vitest";
import {
  extractRoutineTemplatePlaceholders,
  renderRoutineTemplateInstructions,
} from "./render.js";
import type { RoutineTemplateSetupField } from "./types.js";

const SAMPLE_FIELDS: RoutineTemplateSetupField[] = [
  {
    key: "github_author",
    label: "GitHub username",
    type: "text",
    required: true,
  },
  {
    key: "merge_mode",
    label: "When checks & review pass",
    type: "select",
    default: "auto_merge",
    options: [
      { value: "auto_merge", label: "Merge automatically when green" },
      { value: "ask_first", label: "Notify me in chat before merging" },
    ],
  },
];

describe("renderRoutineTemplateInstructions", () => {
  it("substitutes explicit setup values and select defaults cleanly", () => {
    const result = renderRoutineTemplateInstructions(
      "Check PRs by `{{github_author}}` using policy `{{merge_mode}}` ({{merge_mode_label}}).",
      { github_author: "  octocat  " },
      SAMPLE_FIELDS,
    );

    expect(result.unresolvedKeys).toEqual([]);
    expect(result.rendered).toBe(
      "Check PRs by `octocat` using policy `auto_merge` (Merge automatically when green).",
    );
  });

  it("overrides field defaults when a non-empty setup value is provided", () => {
    const result = renderRoutineTemplateInstructions(
      "Policy: {{merge_mode}} -> {{merge_mode_label}}",
      { merge_mode: "ask_first" },
      SAMPLE_FIELDS,
    );

    expect(result.unresolvedKeys).toEqual([]);
    expect(result.rendered).toBe("Policy: ask_first -> Notify me in chat before merging");
  });

  it("reports deduplicated unresolvedKeys and preserves unreplaced tokens", () => {
    const result = renderRoutineTemplateInstructions(
      "Author {{github_author}} on {{staging_url}} (again {{github_author}})",
      { github_author: "   " },
      SAMPLE_FIELDS,
    );

    expect(result.unresolvedKeys).toEqual(["github_author", "staging_url"]);
    expect(result.rendered).toBe(
      "Author {{github_author}} on {{staging_url}} (again {{github_author}})",
    );
  });

  it("extracts unique placeholder names in order of appearance", () => {
    expect(
      extractRoutineTemplatePlaceholders("{{ a }} then {{b}} then {{a}}"),
    ).toEqual(["a", "b"]);
  });
});

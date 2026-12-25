import { describe, expect, it } from "vitest";
import { parseFrontmatterMarkdown } from "./frontmatter.js";

describe("parseFrontmatterMarkdown", () => {
  it("parses nested maps, sequences of objects, and nested option arrays", () => {
    const raw = `---
key: paperclipai/routines/example
name: Example routine
order: 2
defaultSchedule:
  frequency: hourly
  intervalHours: 6
  minute: 0
requiredConnections: [github, sentry]
optionalConnections: []
setupFields:
  - key: github_author
    label: GitHub username
    type: text
    placeholder: "https://github.com/octocat"
    required: true
  - key: merge_mode
    label: 'When checks & review pass'
    type: select
    default: auto_merge
    options:
      - value: auto_merge
        label: Merge automatically when green
      - value: ask_first
        label: Notify me in chat before merging
---

Run the routine for \`{{github_author}}\`.
`;

    const parsed = parseFrontmatterMarkdown(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.body).toBe("Run the routine for `{{github_author}}`.");
    expect(parsed.frontmatter).toEqual({
      key: "paperclipai/routines/example",
      name: "Example routine",
      order: 2,
      defaultSchedule: {
        frequency: "hourly",
        intervalHours: 6,
        minute: 0,
      },
      requiredConnections: ["github", "sentry"],
      optionalConnections: [],
      setupFields: [
        {
          key: "github_author",
          label: "GitHub username",
          type: "text",
          placeholder: "https://github.com/octocat",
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
      ],
    });
  });

  it("handles missing frontmatter gracefully", () => {
    const parsed = parseFrontmatterMarkdown("Just markdown body.\n");
    expect(parsed.hasFrontmatter).toBe(false);
    expect(parsed.frontmatter).toEqual({});
    expect(parsed.body).toBe("Just markdown body.");
  });

  it("parses scalar types including booleans, null, numbers, and single-quoted escapes", () => {
    const raw = `---
enabled: true
disabled: false
emptyVal: null
tildeVal: ~
count: 42
note: 'It''s ready'
url: https://staging.example.com
---

Body`;

    const parsed = parseFrontmatterMarkdown(raw);
    expect(parsed.frontmatter).toEqual({
      enabled: true,
      disabled: false,
      emptyVal: null,
      tildeVal: null,
      count: 42,
      note: "It's ready",
      url: "https://staging.example.com",
    });
  });

  it("rejects YAML block scalars and unexpected indented lines instead of dropping keys", () => {
    const withBlockScalar = `---
setupFields:
  - key: github_author
    hint: >
      Multi-line description
    required: true
---
Body`;
    expect(() => parseFrontmatterMarkdown(withBlockScalar)).toThrow(/block scalar/i);

    const withIndentedContinuation = `---
name: Example
  stray_nested: true
required: true
---
Body`;
    expect(() => parseFrontmatterMarkdown(withIndentedContinuation)).toThrow(/Unexpected indented/i);
  });
});

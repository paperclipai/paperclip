import { describe, expect, it } from "vitest";
import { splitSkillMarkdown } from "./skills.js";

describe("openhands skills", () => {
  it("reads plain, quoted, folded, and literal descriptions", () => {
    expect(splitSkillMarkdown("---\ndescription: Plain text\n---\nBody").description).toBe("Plain text");
    expect(splitSkillMarkdown("---\ndescription: 'Quoted text'\n---\nBody").description).toBe("Quoted text");
    expect(
      splitSkillMarkdown("---\nname: x\ndescription: >\n  First line\n  second line\nversion: 1\n---\nBody"),
    ).toEqual({ description: "First line second line", body: "Body" });
    expect(splitSkillMarkdown("---\ndescription: |-\n  Line one\n  Line two\n---\nBody").description).toBe(
      "Line one\nLine two",
    );
    expect(splitSkillMarkdown("No front matter").description).toBeNull();
  });
});

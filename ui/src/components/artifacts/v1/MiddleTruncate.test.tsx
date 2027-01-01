// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { fitMiddle, MiddleTruncate, splitForMiddle } from "./MiddleTruncate";

describe("splitForMiddle", () => {
  it("keeps the last eight characters and the extension whole", () => {
    expect(splitForMiddle("Q4-board-review-final-v3.pdf")).toEqual(["Q4-board-review-", "final-v3.pdf"]);
    expect(splitForMiddle("Delete dialog and affected settings.png")).toEqual(["Delete dialog and affected ", "settings.png"]);
  });

  it("does not split a short name", () => {
    expect(splitForMiddle("notes.md")).toEqual(["", "notes.md"]);
    expect(splitForMiddle("launch-plan.md")).toEqual(["", "launch-plan.md"]);
  });
});

describe("MiddleTruncate", () => {
  it("lets only the start of a long name shrink and keeps the full name as its title", () => {
    const html = renderToStaticMarkup(<MiddleTruncate text="Q4-board-review-final-v3.pdf" />);
    expect(html).toContain('title="Q4-board-review-final-v3.pdf"');
    expect(html).toContain('<span class="min-w-0 truncate">Q4-board-review-</span><span class="whitespace-pre shrink-0">final-v3.pdf</span>');
  });
});

describe("fitMiddle", () => {
  const within = (max: number) => (candidate: string) => candidate.length <= max;

  it("keeps a name that fits", () => {
    expect(fitMiddle("Q4-board-review-final-v3.pdf", within(40))).toBe("Q4-board-review-final-v3.pdf");
  });

  it("drops just enough of the middle to fit, keeping the end and the type", () => {
    expect(fitMiddle("Q4-board-review-final-v3.pdf", within(20))).toBe("Q4-boar…final-v3.pdf");
    expect(fitMiddle("Delete dialog and affected settings.png", within(26))).toBe("Delete dialog…settings.png");
  });

  it("renders the whole name at first and leaves fitting to the browser", () => {
    const html = renderToStaticMarkup(<MiddleTruncate text="Delete dialog and affected settings.png" lines={2} />);
    expect(html).toContain('title="Delete dialog and affected settings.png"');
    expect(html).toContain(">Delete dialog and affected settings.png</span>");
  });
});

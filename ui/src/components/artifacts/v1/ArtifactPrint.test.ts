import { describe, expect, it } from "vitest";
import { fitPrint } from "./ArtifactPrint";
import { MIN_PRINT_ASPECT, SHEET, SINGLE_BOX, STACK_BOX } from "./geometry";

describe("fitPrint", () => {
  it("fits a landscape print to the stack box by width and a portrait one by height", () => {
    expect(fitPrint(4 / 3, STACK_BOX)).toEqual({ width: 245, height: 183.75, border: 3.3 });
    expect(fitPrint(3 / 4, STACK_BOX)).toEqual({ width: 165, height: 220, border: 3.3 });
  });

  it("never lets a print grow past the box", () => {
    for (const aspect of [0.6, 1, 2, 16 / 9]) {
      const print = fitPrint(aspect, STACK_BOX);
      expect(print.width).toBeLessThanOrEqual(STACK_BOX.maxWidth);
      expect(print.height).toBeLessThanOrEqual(STACK_BOX.maxHeight);
      expect(print.width / print.height).toBeCloseTo(aspect, 2);
    }
  });

  it("crops a very tall picture into a print 70% as wide as a sheet", () => {
    expect(MIN_PRINT_ASPECT).toBeCloseTo((SHEET.width * 0.7) / SHEET.height, 5);
    for (const aspect of [0.1, 0.25, 0.5]) {
      const print = fitPrint(aspect, STACK_BOX);
      expect(print.height).toBe(STACK_BOX.maxHeight);
      expect(print.width / print.height).toBeCloseTo(MIN_PRINT_ASPECT, 2);
    }
    expect(fitPrint(0.1, STACK_BOX).width).toBeCloseTo(128.33, 1);
    expect(fitPrint(0.7, STACK_BOX).width).toBeCloseTo(154, 0);
  });

  it("assumes 4:3 until the picture's ratio is known", () => {
    expect(fitPrint(null, SINGLE_BOX)).toEqual({ width: 240, height: 180, border: 4 });
    expect(fitPrint(0, SINGLE_BOX)).toEqual(fitPrint(undefined, SINGLE_BOX));
  });
});

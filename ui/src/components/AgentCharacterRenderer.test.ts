// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { CharacterRenderer } from "@paperclipai/shared/cliplab/renderer";

afterEach(() => { vi.restoreAllMocks(); });

function failedRendererCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const canvas = document.createElement("canvas");
  expect(() => new CharacterRenderer(canvas, { width: 64, height: 64 })).toThrow("Error creating WebGL context");
  return canvas;
}

it("ignores a context restore on a canvas whose WebGL renderer failed to start", () => {
  const canvas = failedRendererCanvas();
  const errors: unknown[] = [];
  const record = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
  window.addEventListener("error", record);
  try {
    canvas.dispatchEvent(new Event("webglcontextrestored"));
  } finally {
    window.removeEventListener("error", record);
  }
  expect(errors).toEqual([]);
});


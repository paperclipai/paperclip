import { describe, expect, it, vi } from "vitest";
import { cn } from "./utils";

vi.mock("./ui-refresh", () => ({ uiRefresh: true }));

describe("Paperclip typography utilities with UI Refresh", () => {
  it("keeps type size and ink independent in either order", () => {
    expect(cn("text-copy", "text-foreground")).toBe("text-copy text-foreground");
    expect(cn("text-muted-foreground", "text-label")).toBe("text-muted-foreground text-label");
    expect(cn("text-sm text-section", "text-info text-success")).toBe("text-section text-success");
    expect(cn("sm:text-copy sm:text-sm")).toBe("sm:text-sm");
  });

  it("keeps label weight independent from the font family", () => {
    expect(cn("font-mono font-semibold", "font-label")).toBe("font-mono font-label");
    expect(cn("font-label", "font-normal")).toBe("font-normal");
  });
});

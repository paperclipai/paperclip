// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/ui/avatar", () => ({
  Avatar: ({ children }: { children: React.ReactNode }) => <span data-slot="avatar">{children}</span>,
  AvatarImage: ({ src, alt }: { src?: string; alt?: string }) => <img src={src} alt={alt} />,
  AvatarFallback: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

import { Identity } from "./Identity";

describe("Identity", () => {
  it("appends a size-appropriate retina thumbnail bucket to local asset avatar URLs", () => {
    const cases = [
      { size: "xs" as const, expected: "/api/assets/u1/content?size=48" },
      { size: "sm" as const, expected: "/api/assets/u1/content?size=48" },
      { size: "default" as const, expected: "/api/assets/u1/content?size=64" },
      { size: "lg" as const, expected: "/api/assets/u1/content?size=96" },
    ];
    for (const { size, expected } of cases) {
      const container = document.createElement("div");
      container.innerHTML = renderToStaticMarkup(
        <Identity name="Alex" avatarUrl="/api/assets/u1/content" size={size} />,
      );
      expect(container.querySelector("img")!.getAttribute("src")).toBe(expected);
    }
  });

  it("leaves external and already-sized avatar URLs unchanged", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <Identity name="Alex" avatarUrl="https://cdn.example.test/alex.png" size="sm" />,
    );
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.example.test/alex.png");

    container.innerHTML = renderToStaticMarkup(
      <Identity name="Alex" avatarUrl="/api/assets/u1/content?size=128" size="sm" />,
    );
    expect(container.querySelector("img")!.getAttribute("src")).toBe("/api/assets/u1/content?size=128");
  });
});

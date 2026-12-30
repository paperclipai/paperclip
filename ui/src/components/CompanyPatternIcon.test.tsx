// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompanyPatternIcon } from "./CompanyPatternIcon";

describe("CompanyPatternIcon", () => {
  it("appends a retina thumbnail size to local company asset logo URLs", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <CompanyPatternIcon companyName="Acme" logoUrl="/api/assets/logo-1/content" />,
    );
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/api/assets/logo-1/content?size=128");
  });

  it("leaves already-sized and external logo URLs untouched", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <CompanyPatternIcon companyName="Acme" logoUrl="/api/assets/logo-1/content?size=64" />,
    );
    expect(container.querySelector("img")!.getAttribute("src")).toBe("/api/assets/logo-1/content?size=64");

    container.innerHTML = renderToStaticMarkup(
      <CompanyPatternIcon companyName="Acme" logoUrl="https://cdn.example.test/logo.png" />,
    );
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.example.test/logo.png");
  });
});

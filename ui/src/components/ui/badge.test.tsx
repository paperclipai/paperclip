// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Badge } from "./badge";

it("applies count geometry to numbers and capped totals without treating labels as counts", () => {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<>
    <Badge>{0}</Badge>
    <Badge data-slot="mobile-nav-badge">{1}</Badge>
    <Badge>16</Badge>
    <Badge>99+</Badge>
    <Badge>BOB-1</Badge>
    <Badge>{2} active</Badge>
    <Badge asChild><a href="/projects">Projects</a></Badge>
  </>);
  expect(Array.from(container.querySelectorAll(".count-badge"), el => el.textContent)).toEqual(["0", "1", "16", "99+"]);
  expect(container.querySelector('[data-slot="mobile-nav-badge"]')?.textContent).toBe("1");
});

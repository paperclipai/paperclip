

import { expect as expectTabList, it as testTabList } from "vitest";
import * as tabListMarkdown from "./textarea-list-markdown";

testTabList("recognizes nested bullets under tab-separated list markers", () => {
  for (const parent of ["-\tparent", "10.\tparent", "-\t[x] parent", "  -\tparent"]) {
    const spans = tabListMarkdown.getLineSpans(`${parent}\n    - child`);
    const flags = tabListMarkdown.getCodeBlockLineFlags(spans);

    expectTabList(flags, parent).toEqual([false, false]);
    expectTabList(tabListMarkdown.parseNonCodeListLine(spans, flags, 1)).toMatchObject({
      kind: "unordered",
      content: "child",
    });
  }
});

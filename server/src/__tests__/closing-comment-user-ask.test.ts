import { describe, expect, it } from "vitest";
import { findUserAskInClosingComment } from "../services/closing-comment-user-ask.ts";

const REAL_CLOSING_ASKS = [
  `### Your decision

The runners now cost about $33–38 a month, and the budget is $25. You can:
- raise that budget to about $40 so that it alerts on real anomalies, or
- keep it at $25 and accept the alert every month.

I have not changed anything.`,
  `### Your decision
The choice from before still stands, with a new figure: raise the budget to about **$50**, or keep it at $25 and accept the monthly alert. Tell me if you want me to look into that. I have not changed anything.`,
  `### Your decision
1. **I recommend this:** I add the CI runners alert to \`infra/identity/budget.tf\`.
2. Change only the credits setting in the console now.

I have not changed anything. Tell me which one you want, and the amounts.`,
];

describe("findUserAskInClosingComment", () => {
  it.each(REAL_CLOSING_ASKS)("finds the ask in a real closing comment (%#)", (body) => {
    expect(findUserAskInClosingComment(body)).not.toBeNull();
  });

  it.each([
    "Should I raise the budget too?",
    "Do you want me to open the upstream PR?",
    "Please confirm the amounts before I apply.",
    "**Your step:** run the apply.",
    "The module needs you to run `tofu apply` once.",
    "  ## Your decision\nPick 1 or 2.",
    "##  Action needed\nRotate the key.",
    "Which option from the list above do you want?",
    "Is 3 > 2? Should I merge?",
    "Should`x`I merge?",
    "Before the release you must\n   approve the migration.",
  ])("finds a plain ask: %s", (body) => {
    expect(findUserAskInClosingComment(body)).not.toBeNull();
  });

  it.each([
    ["### Your decision\nPick one.", "Your decision"],
    ["**Your call**: keep it or drop it.", "Your call"],
    ["Should I merge it now?", "Should I merge it now?"],
  ])("returns the ask without markdown: %s", (body, ask) => {
    expect(findUserAskInClosingComment(body)).toBe(ask);
  });

  it.each([
    "Done. Merged the PR and verified the deploy is healthy.",
    "I decided to keep the budget at £50, because December is heading for £45.",
    "You asked this, and I kept it as agreed:\n\n> Should I raise it?",
    "Ran this:\n```sh\n# should I? yes\necho ok\n```",
    "Ran `should I merge?` from the old script.",
    "  > Should I raise it?",
    "Done. Thanks for **your input** earlier.",
    null,
    undefined,
    "",
  ])("ignores a comment with no ask for the user: %s", (body) => {
    expect(findUserAskInClosingComment(body)).toBeNull();
  });
});

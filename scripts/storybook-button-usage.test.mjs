import assert from "node:assert/strict";
import { test } from "node:test";
import { buttonReferences } from "./storybook-button-usage.mjs";

const file = "ui/src/pages/Example.tsx";
const pick = entries => entries.map(({ line, variant, size }) => ({ line, variant, size }));

test("counts named and namespace Button imports with literal, dynamic, and spread props", () => {
  const source = [
    'import { Button } from "@/components/ui/button";',
    'import * as ui from "../components/ui/button";',
    "export function Example(props: { tone: string }) {",
    "  return (<>",
    '    <Button variant="ghost" size={"sm"}>A</Button>',
    "    <Button variant={props.tone} {...props}>B</Button>",
    '    <Button {...props} size="lg">C</Button>',
    "    <ui.Button>D</ui.Button>",
    "    <ui.Other>E</ui.Other>",
    "  </>);",
    "}",
  ].join("\n");
  assert.deepEqual(pick(buttonReferences(source, file, "app")), [
    { line: 5, variant: "ghost", size: "sm" },
    { line: 6, variant: "dynamic / spread", size: "dynamic / spread" },
    { line: 7, variant: "dynamic / spread", size: "lg" },
    { line: 8, variant: "default", size: "default" },
  ]);
});

test("ignores other modules, aliased non-Button imports, and shadowed locals", () => {
  const source = [
    'import { Button as Btn, buttonVariants as Button2 } from "@/components/ui/button";',
    'import { Button } from "@/components/other";',
    "const items = [1].map((Btn) => <Btn />);",
    "function Inner() { const Btn = () => null; return <Btn />; }",
    "export const ok = <Btn variant='outline' />;",
    "export const nope = <><Button /><Button2 /></>;",
  ].join("\n");
  assert.deepEqual(pick(buttonReferences(source, file, "app")), [{ line: 5, variant: "outline", size: "default" }]);
});

test("treats var declared in a nested block as shadowing for the whole enclosing function", () => {
  const source = [
    'import { Button } from "@/components/ui/button";',
    "export function Hoisted(flag: boolean) {",
    "  const early = <Button />;",
    "  if (flag) { var Button = () => null; }",
    "  return <>{early}<Button /></>;",
    "}",
    "export function Lexical(flag: boolean) {",
    "  if (flag) { let Button = () => null; }",
    '  return <Button size="sm" />;',
    "}",
    "export class Holder { static { { var Button = 1; } } render() { return <Button />; } }",
  ].join("\n");
  assert.deepEqual(pick(buttonReferences(source, file, "app")), [
    { line: 9, variant: "default", size: "sm" },
    { line: 11, variant: "default", size: "default" },
  ]);
});

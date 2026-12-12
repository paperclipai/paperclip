import { afterEach, expect, it } from "vitest";
import { _resetPluginModuleLoader, _rewriteBareSpecifiersForTests as rewrite } from "./slots";

afterEach(() => _resetPluginModuleLoader());

it("rewrites the bare imports of a minified bundle", () => {
  const source = 'import{jsx as e}from"react/jsx-runtime";import{useState as t}from\'react\';export{x}from"@paperclipai/plugin-sdk/ui";import"react-dom";import{createRoot as r}from"react-dom/client";import{usePluginData as d}from"@paperclipai/plugin-sdk/ui/hooks";';
  const rewritten = rewrite(source);
  expect(rewritten).not.toMatch(/["'](react|react\/jsx-runtime|react-dom|react-dom\/client|@paperclipai\/plugin-sdk\/ui|@paperclipai\/plugin-sdk\/ui\/hooks)["']/);
  expect(rewritten.match(/from"blob:|from'blob:|import"blob:/g)).toHaveLength(6);
});

it("leaves imports of unknown packages alone", () => {
  const source = 'import{debounce as d}from"lodash";import"./local.js";';
  expect(rewrite(source)).toBe(source);
});

it("leaves the same specifier alone outside an import", () => {
  const source = 'const label="react";const kind=transform("react");';
  expect(rewrite(source)).toBe(source);
});

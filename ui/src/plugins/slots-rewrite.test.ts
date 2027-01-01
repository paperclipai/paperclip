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

it("leaves import-like text inside strings alone", () => {
  const source = `const a='import"react"';const b="from'react'";const c="say \\"from\\"";import"react";`;
  const rewritten = rewrite(source);
  expect(rewritten.startsWith(`const a='import"react"';const b="from'react'";const c="say \\"from\\"";import"blob:`)).toBe(true);
});

it("leaves import-like text inside template literals alone", () => {
  const source = 'const a=`from"react"`;const b=`${f(`import"react"`)}from"react"`;import"react";';
  const rewritten = rewrite(source);
  expect(rewritten.startsWith('const a=`from"react"`;const b=`${f(`import"react"`)}from"react"`;import"blob:')).toBe(true);
});

it("leaves import-like text inside comments alone", () => {
  const source = '// import"react"\n/* from"react" */import/* side effect */"react";';
  const rewritten = rewrite(source);
  expect(rewritten.startsWith('// import"react"\n/* from"react" */import/* side effect */"blob:')).toBe(true);
});

it("leaves import-like text inside regular expressions alone", () => {
  const source = 'const a=/from"react"/g;const b=x.split(/[/"]import"react"/);import"react";';
  const rewritten = rewrite(source);
  expect(rewritten.startsWith('const a=/from"react"/g;const b=x.split(/[/"]import"react"/);import"blob:')).toBe(true);
});

it.each(["if(a)", "while(f(a))", "for(;a;)", "for await(const a of b)", "with(a)"])("leaves a regular expression after %s alone", (head) => {
  const source = `${head}/from"react"/.test(b);import"react";`;
  expect(rewrite(source).startsWith(`${head}/from"react"/.test(b);import"blob:`)).toBe(true);
});

it("reads a slash after a call or a method named like a keyword as division", () => {
  const source = 'const a=f(b)/2,c=x.if(b)/2,d=(a+b)/2;import{x}from"react";';
  expect(rewrite(source)).toMatch(/from"blob:/);
});

it.each(["obj. if(a)", "obj./* note */if(a)", "obj.\nwhile(a)", "obj?. for(a)", "this.#if(a)", "obj. return"])("reads a slash after the property access %j as division", (access) => {
  const source = `const n=${access}/2;import"react";`;
  expect(rewrite(source).startsWith(`const n=${access}/2;import"blob:`)).toBe(true);
});

it("still reads a keyword after a spread as a keyword", () => {
  const source = 'f(...await/from"react"/.exec(b));import"react";';
  expect(rewrite(source).startsWith('f(...await/from"react"/.exec(b));import"blob:')).toBe(true);
});

it("reads a slash after a value as division, not a regular expression", () => {
  const source = 'const a=b/c,d=e[0]/f(1)/g;i++/2;import{x}from"react";';
  expect(rewrite(source)).toMatch(/from"blob:/);
});

it("leaves a specifier named like an Object property alone", () => {
  const source = 'import"constructor";import{a}from"toString";';
  expect(rewrite(source)).toBe(source);
});

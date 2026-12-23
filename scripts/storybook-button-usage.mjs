import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(path.join(root, "ui/package.json"));
const { parseSync } = require("oxc-parser");

function canonicalImport(source, file) {
  if (source === "@/components/ui/button") return true;
  return source.startsWith(".") && path.posix.normalize(path.posix.join(path.posix.dirname(file), source))
    .replace(/\.[jt]sx?$/, "") === "ui/src/components/ui/button";
}

function propValue(attributes, name, fallback) {
  const explicit = attributes.find(attribute => attribute.type === "JSXAttribute" && attribute.name.name === name);
  if (!explicit) return attributes.some(attribute => attribute.type === "JSXSpreadAttribute") ? "dynamic / spread" : fallback;
  // A subsequent spread may override even an explicit literal.
  if (attributes.slice(attributes.indexOf(explicit) + 1).some(attribute => attribute.type === "JSXSpreadAttribute")) return "dynamic / spread";
  const value = explicit.value?.type === "JSXExpressionContainer" ? explicit.value.expression : explicit.value;
  return value?.type === "Literal" && typeof value.value === "string" ? value.value : "dynamic";
}

function patternNames(pattern, names = []) {
  if (!pattern) return names;
  if (pattern.type === "Identifier") names.push(pattern.name);
  else if (pattern.type === "ObjectPattern") pattern.properties.forEach(property => patternNames(property.type === "RestElement" ? property.argument : property.value, names));
  else if (pattern.type === "ArrayPattern") pattern.elements.forEach(element => patternNames(element, names));
  else if (pattern.type === "RestElement") patternNames(pattern.argument, names);
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, names);
  else if (pattern.type === "TSParameterProperty") patternNames(pattern.parameter, names);
  return names;
}

/** Lexical names a statement list declares in its own block scope (enough to detect a shadowed import). */
function declaredNames(statements) {
  return statements.flatMap(statement => {
    const node = statement?.type === "ExportNamedDeclaration" || statement?.type === "ExportDefaultDeclaration" ? statement.declaration : statement;
    // `var` is function-scoped; varNames() hoists it to the enclosing function, static block, or module.
    if (node?.type === "VariableDeclaration") return node.kind === "var" ? [] : node.declarations.flatMap(declaration => patternNames(declaration.id));
    if ((node?.type === "FunctionDeclaration" || node?.type === "ClassDeclaration") && node.id) return [node.id.name];
    return [];
  });
}

const varScopeTypes = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "StaticBlock"]);

/** `var` names hoisted to the scope that owns `node`, without entering nested function or static-block scopes. */
function varNames(node, names = []) {
  if (Array.isArray(node)) { node.forEach(child => varNames(child, names)); return names; }
  if (!node || typeof node.type !== "string" || varScopeTypes.has(node.type)) return names;
  if (node.type === "VariableDeclaration" && node.kind === "var") node.declarations.forEach(declaration => patternNames(declaration.id, names));
  for (const key in node) if (key !== "type" && node[key] && typeof node[key] === "object") varNames(node[key], names);
  return names;
}

function scopeNames(node) {
  switch (node.type) {
    case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
      return [...node.params.flatMap(param => patternNames(param)), ...(node.type === "FunctionExpression" && node.id ? [node.id.name] : []), ...varNames(node.body)];
    case "StaticBlock": return [...declaredNames(node.body), ...varNames(node.body)];
    case "BlockStatement": return declaredNames(node.body);
    case "SwitchStatement": return declaredNames(node.cases.flatMap(entry => entry.consequent));
    case "CatchClause": return patternNames(node.param);
    case "ForStatement": return node.init?.type === "VariableDeclaration" ? declaredNames([node.init]) : [];
    case "ForInStatement": case "ForOfStatement": return node.left?.type === "VariableDeclaration" ? declaredNames([node.left]) : [];
    case "ClassExpression": return node.id ? [node.id.name] : [];
    default: return null;
  }
}

function lineStarts(source) {
  const starts = [0];
  for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) starts.push(index + 1);
  return starts;
}

function lineAt(starts, offset) {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle; else high = middle - 1;
  }
  return low + 1;
}

/** Count source call sites, never rendered instances or user activity. */
export function buttonReferences(source, file, scope) {
  const { program, errors } = parseSync(file, source, { lang: "tsx", sourceType: "module" });
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const imports = new Map();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || !canonicalImport(statement.source.value, file)) continue;
    for (const specifier of statement.specifiers) imports.set(specifier.local.name, specifier);
  }
  if (!imports.size) return [];
  const starts = lineStarts(source);
  const entries = [];
  // Names declared by enclosing non-module scopes; a hit means the import is shadowed.
  const shadows = [new Set([...declaredNames(program.body), ...varNames(program.body)].filter(name => !imports.has(name)))];
  const shadowed = name => shadows.some(names => names.has(name));
  const visit = node => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node.type !== "string") return;
    if (node.type === "JSXOpeningElement") {
      const name = node.name;
      const local = name.type === "JSXIdentifier" ? name.name : name.type === "JSXMemberExpression" && name.object.type === "JSXIdentifier" ? name.object.name : null;
      const specifier = local && !shadowed(local) ? imports.get(local) : undefined;
      const importedButton = specifier?.type === "ImportSpecifier" && (specifier.imported.name ?? specifier.imported.value) === "Button" && name.type === "JSXIdentifier";
      const namespaceButton = specifier?.type === "ImportNamespaceSpecifier" && name.type === "JSXMemberExpression" && name.property.name === "Button";
      if (importedButton || namespaceButton) entries.push({ file, line: lineAt(starts, node.start), scope,
        variant: propValue(node.attributes, "variant", "default"),
        size: propValue(node.attributes, "size", "default"),
      });
    }
    const names = scopeNames(node);
    if (names) shadows.push(new Set(names));
    for (const key in node) if (key !== "type" && node[key] && typeof node[key] === "object") visit(node[key]);
    if (names) shadows.pop();
  };
  visit(program.body);
  return entries;
}

function walk(directory) {
  return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`;
    return entry.isDirectory() ? walk(file) : /\.tsx$/.test(file) && !/\.(test|spec|stories)\.tsx$/.test(file) ? [file] : [];
  });
}

function inventory() {
  const roots = [["ui/src", "app"]];
  const entries = roots.flatMap(([directory, scope]) => walk(directory).flatMap(file => {
    const source = readFileSync(path.join(root, file), "utf8");
    // Parsing is unnecessary for modules that cannot import the subject.
    return /\bButton\b/.test(source) ? buttonReferences(source, file, scope) : [];
  }));
  return { entries: entries.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line) };
}

/** Storybook-only module: publish counts and locations, without bundling app source text. */
export function storybookButtonUsage() {
  const id = "virtual:paperclip-button-usage";
  return {
    name: "paperclip-button-usage",
    resolveId(value) { if (value === id) return `\0${id}`; },
    load(value) { if (value === `\0${id}`) return `export default ${JSON.stringify(inventory())};`; },
    handleHotUpdate(context) {
      if (!/\/ui\/src\/.*\.tsx$/.test(context.file)) return;
      const module = context.server.moduleGraph.getModuleById(`\0${id}`);
      if (module) { context.server.moduleGraph.invalidateModule(module); return [...context.modules, module]; }
    },
  };
}

export type CelAstNode =
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "id"; name: string }
  | { kind: "list"; elements: CelAstNode[] }
  | { kind: "map"; entries: Array<[CelAstNode, CelAstNode]> }
  | { kind: "unary"; op: "!" | "-"; operand: CelAstNode }
  | {
      kind: "binary";
      op:
        | "||"
        | "&&"
        | "=="
        | "!="
        | "in"
        | "<"
        | "<="
        | ">"
        | ">="
        | "+"
        | "-"
        | "*"
        | "/"
        | "%";
      left: CelAstNode;
      right: CelAstNode;
    }
  | { kind: "ternary"; cond: CelAstNode; truthy: CelAstNode; falsy: CelAstNode }
  | { kind: "member"; target: CelAstNode; property: string; optional: boolean }
  | { kind: "index"; target: CelAstNode; index: CelAstNode }
  | { kind: "call"; fn: string; args: CelAstNode[] }
  | { kind: "rcall"; target: CelAstNode; method: string; args: CelAstNode[] };

export class CelSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CelSyntaxError";
  }
}

type TokenKind =
  | "eof"
  | "number"
  | "string"
  | "id"
  | "op"
  | "punct";

interface Token {
  kind: TokenKind;
  value: string;
  numValue?: number;
  pos: number;
}

const FORBIDDEN_PROPS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_EVAL_STEPS = 10_000;

function tokenizeCel(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n") i += 1;
      continue;
    }

    const pos = i;

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let str = "";
      let closed = false;
      while (i < len) {
        const c = input[i]!;
        if (c === "\\") {
          const next = input[i + 1];
          if (next === undefined) throw new CelSyntaxError(`Unterminated string escape at ${i}`);
          if (next === "n") str += "\n";
          else if (next === "r") str += "\r";
          else if (next === "t") str += "\t";
          else str += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) throw new CelSyntaxError(`Unterminated string literal at ${pos}`);
      tokens.push({ kind: "string", value: str, pos });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      let numStr = "";
      while (i < len && input[i]! >= "0" && input[i]! <= "9") {
        numStr += input[i]!;
        i += 1;
      }
      if (input[i] === "." && input[i + 1] !== undefined && input[i + 1]! >= "0" && input[i + 1]! <= "9") {
        numStr += ".";
        i += 1;
        while (i < len && input[i]! >= "0" && input[i]! <= "9") {
          numStr += input[i]!;
          i += 1;
        }
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) throw new CelSyntaxError(`Invalid numeric literal '${numStr}'`);
      tokens.push({ kind: "number", value: numStr, numValue: parsed, pos });
      continue;
    }

    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      let ident = "";
      while (
        i < len &&
        ((input[i]! >= "a" && input[i]! <= "z") ||
          (input[i]! >= "A" && input[i]! <= "Z") ||
          (input[i]! >= "0" && input[i]! <= "9") ||
          input[i] === "_")
      ) {
        ident += input[i]!;
        i += 1;
      }
      tokens.push({ kind: "id", value: ident, pos });
      continue;
    }

    // Reject JS strict triple operators explicitly
    if (input.startsWith("===", i) || input.startsWith("!==", i)) {
      throw new CelSyntaxError(`Unsupported operator '${input.slice(i, i + 3)}' at ${pos}; use '==' or '!='`);
    }

    const two = input.slice(i, i + 2);
    if (two === "||" || two === "&&" || two === "==" || two === "!=" || two === "<=" || two === ">=" || two === ".?") {
      tokens.push({ kind: "op", value: two, pos });
      i += 2;
      continue;
    }

    if ("+-*/%<>!".includes(ch)) {
      tokens.push({ kind: "op", value: ch, pos });
      i += 1;
      continue;
    }

    if ("()[]{},.:?".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, pos });
      i += 1;
      continue;
    }

    throw new CelSyntaxError(`Unexpected character '${ch}' at position ${pos}`);
  }

  tokens.push({ kind: "eof", value: "", pos: i });
  return tokens;
}

export function parseCelAst(expression: string): CelAstNode {
  const tokens = tokenizeCel(expression);
  let idx = 0;

  const peek = (): Token => tokens[idx]!;
  const consume = (): Token => {
    const t = tokens[idx]!;
    idx += 1;
    return t;
  };
  const matchPunct = (val: string): boolean => {
    if (peek().kind === "punct" && peek().value === val) {
      idx += 1;
      return true;
    }
    return false;
  };
  const expectPunct = (val: string) => {
    const t = peek();
    if (t.kind !== "punct" || t.value !== val) {
      throw new CelSyntaxError(`Expected '${val}' at position ${t.pos}, found '${t.value || t.kind}'`);
    }
    idx += 1;
  };

  function parseExpr(): CelAstNode {
    const cond = parseOr();
    if (matchPunct("?")) {
      const truthy = parseExpr();
      expectPunct(":");
      const falsy = parseExpr();
      return { kind: "ternary", cond, truthy, falsy };
    }
    return cond;
  }

  function parseOr(): CelAstNode {
    let left = parseAnd();
    while (peek().kind === "op" && peek().value === "||") {
      consume();
      const right = parseAnd();
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  function parseAnd(): CelAstNode {
    let left = parseRelation();
    while (peek().kind === "op" && peek().value === "&&") {
      consume();
      const right = parseRelation();
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  function parseRelation(): CelAstNode {
    let left = parseAddition();
    while (true) {
      const t = peek();
      if (
        (t.kind === "op" &&
          (t.value === "==" ||
            t.value === "!=" ||
            t.value === "<" ||
            t.value === "<=" ||
            t.value === ">" ||
            t.value === ">=")) ||
        (t.kind === "id" && t.value === "in")
      ) {
        consume();
        const right = parseAddition();
        left = {
          kind: "binary",
          op: t.value as "==" | "!=" | "<" | "<=" | ">" | ">=" | "in",
          left,
          right,
        };
      } else {
        break;
      }
    }
    return left;
  }

  function parseAddition(): CelAstNode {
    let left = parseMultiplication();
    while (peek().kind === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value as "+" | "-";
      const right = parseMultiplication();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseMultiplication(): CelAstNode {
    let left = parseUnary();
    while (
      peek().kind === "op" &&
      (peek().value === "*" || peek().value === "/" || peek().value === "%")
    ) {
      const op = consume().value as "*" | "/" | "%";
      const right = parseUnary();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseUnary(): CelAstNode {
    const t = peek();
    if (t.kind === "op" && (t.value === "!" || t.value === "-")) {
      consume();
      const operand = parseUnary();
      return { kind: "unary", op: t.value as "!" | "-", operand };
    }
    return parsePostfix();
  }

  function parseArgList(): CelAstNode[] {
    const args: CelAstNode[] = [];
    if (matchPunct(")")) return args;
    while (true) {
      args.push(parseExpr());
      if (matchPunct(")")) break;
      expectPunct(",");
      if (matchPunct(")")) break;
    }
    return args;
  }

  function parsePostfix(): CelAstNode {
    let node = parsePrimary();
    while (true) {
      const t = peek();
      if ((t.kind === "punct" && t.value === ".") || (t.kind === "op" && t.value === ".?")) {
        const optional = t.value === ".?";
        consume();
        const propTok = peek();
        if (propTok.kind !== "id") {
          throw new CelSyntaxError(`Expected identifier after '${t.value}' at position ${propTok.pos}`);
        }
        consume();
        if (!optional && matchPunct("(")) {
          const args = parseArgList();
          node = { kind: "rcall", target: node, method: propTok.value, args };
        } else {
          node = { kind: "member", target: node, property: propTok.value, optional };
        }
        continue;
      }
      if (matchPunct("[")) {
        const index = parseExpr();
        expectPunct("]");
        node = { kind: "index", target: node, index };
        continue;
      }
      break;
    }
    return node;
  }

  function parsePrimary(): CelAstNode {
    const t = peek();
    if (t.kind === "number") {
      consume();
      return { kind: "literal", value: t.numValue! };
    }
    if (t.kind === "string") {
      consume();
      return { kind: "literal", value: t.value };
    }
    if (t.kind === "id") {
      consume();
      if (t.value === "true") return { kind: "literal", value: true };
      if (t.value === "false") return { kind: "literal", value: false };
      if (t.value === "null") return { kind: "literal", value: null };
      if (matchPunct("(")) {
        const args = parseArgList();
        return { kind: "call", fn: t.value, args };
      }
      return { kind: "id", name: t.value };
    }
    if (matchPunct("(")) {
      const inner = parseExpr();
      expectPunct(")");
      return inner;
    }
    if (matchPunct("[")) {
      const elements: CelAstNode[] = [];
      if (!matchPunct("]")) {
        while (true) {
          elements.push(parseExpr());
          if (matchPunct("]")) break;
          expectPunct(",");
          if (matchPunct("]")) break;
        }
      }
      return { kind: "list", elements };
    }
    if (matchPunct("{")) {
      const entries: Array<[CelAstNode, CelAstNode]> = [];
      if (!matchPunct("}")) {
        while (true) {
          const k = parseExpr();
          expectPunct(":");
          const v = parseExpr();
          entries.push([k, v]);
          if (matchPunct("}")) break;
          expectPunct(",");
          if (matchPunct("}")) break;
        }
      }
      return { kind: "map", entries };
    }

    throw new CelSyntaxError(`Unexpected token '${t.value || t.kind}' at position ${t.pos}`);
  }

  const root = parseExpr();
  if (peek().kind !== "eof") {
    throw new CelSyntaxError(`Unexpected trailing token '${peek().value}' at position ${peek().pos}`);
  }
  return root;
}

export function collectCelChildNodes(node: CelAstNode): CelAstNode[] {
  switch (node.kind) {
    case "literal":
    case "id":
      return [];
    case "list":
      return node.elements;
    case "map":
      return node.entries.flatMap(([k, v]) => [k, v]);
    case "unary":
      return [node.operand];
    case "binary":
      return [node.left, node.right];
    case "ternary":
      return [node.cond, node.truthy, node.falsy];
    case "member":
      return [node.target];
    case "index":
      return [node.target, node.index];
    case "call":
      return node.args;
    case "rcall":
      return [node.target, ...node.args];
  }
}

export function extractCelMemberChain(node: CelAstNode): string[] | null {
  if (node.kind === "id") return [node.name];
  if (node.kind === "member") {
    const prefix = extractCelMemberChain(node.target);
    return prefix ? [...prefix, node.property] : null;
  }
  if (
    node.kind === "index" &&
    node.index.kind === "literal" &&
    typeof node.index.value === "string"
  ) {
    const prefix = extractCelMemberChain(node.target);
    return prefix ? [...prefix, node.index.value] : null;
  }
  return null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function safeGetProp(target: unknown, prop: string): unknown {
  if (FORBIDDEN_PROPS.has(prop) || target === null || target === undefined) return null;
  if (isPlainRecord(target)) {
    return Object.prototype.hasOwnProperty.call(target, prop) ? (target[prop] ?? null) : null;
  }
  return null;
}

function deepEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEquals(item, b[i]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEquals(a[k], b[k]),
    );
  }
  return false;
}

function computeSize(val: unknown): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === "string" || Array.isArray(val)) return val.length;
  if (isPlainRecord(val)) return Object.keys(val).length;
  throw new CelSyntaxError(`size() is not supported on ${typeof val}`);
}

function computeIsEmpty(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === "string") return val.trim().length === 0;
  if (Array.isArray(val)) return val.length === 0;
  if (isPlainRecord(val)) return Object.keys(val).length === 0;
  return false;
}

export function evaluateCelAst(root: CelAstNode, baseContext: Record<string, unknown>): unknown {
  let steps = 0;

  // Provide seamless synonyms (`r` <-> `record`, `rows` <-> `items`, `count`)
  const normalizedBase: Record<string, unknown> = { ...baseContext };
  if ("r" in normalizedBase && !("record" in normalizedBase)) {
    normalizedBase.record = normalizedBase.r;
  } else if ("record" in normalizedBase && !("r" in normalizedBase)) {
    normalizedBase.r = normalizedBase.record;
  }
  if ("rows" in normalizedBase && !("items" in normalizedBase)) {
    normalizedBase.items = normalizedBase.rows;
  } else if ("items" in normalizedBase && !("rows" in normalizedBase)) {
    normalizedBase.rows = normalizedBase.items;
  }
  if (!("count" in normalizedBase) && Array.isArray(normalizedBase.rows)) {
    normalizedBase.count = normalizedBase.rows.length;
  }

  function evalNode(node: CelAstNode, scope: Record<string, unknown>): unknown {
    steps += 1;
    if (steps > MAX_EVAL_STEPS) {
      throw new CelSyntaxError("CEL expression exceeded evaluation step budget");
    }

    switch (node.kind) {
      case "literal":
        return node.value;

      case "id":
        if (FORBIDDEN_PROPS.has(node.name)) return null;
        return Object.prototype.hasOwnProperty.call(scope, node.name) ? scope[node.name] : null;

      case "list":
        return node.elements.map((el) => evalNode(el, scope));

      case "map": {
        const obj: Record<string, unknown> = {};
        for (const [kNode, vNode] of node.entries) {
          const k = String(evalNode(kNode, scope));
          if (!FORBIDDEN_PROPS.has(k)) {
            obj[k] = evalNode(vNode, scope);
          }
        }
        return obj;
      }

      case "unary": {
        const val = evalNode(node.operand, scope);
        if (node.op === "!") return !Boolean(val);
        if (typeof val !== "number") throw new CelSyntaxError("Unary '-' expects a number");
        return -val;
      }

      case "ternary": {
        const cond = evalNode(node.cond, scope);
        return Boolean(cond) ? evalNode(node.truthy, scope) : evalNode(node.falsy, scope);
      }

      case "member": {
        const target = evalNode(node.target, scope);
        return safeGetProp(target, node.property);
      }

      case "index": {
        const target = evalNode(node.target, scope);
        const idx = evalNode(node.index, scope);
        if (Array.isArray(target) && typeof idx === "number") {
          return idx >= 0 && idx < target.length ? target[idx] : null;
        }
        if (isPlainRecord(target) && typeof idx === "string") {
          return safeGetProp(target, idx);
        }
        return null;
      }

      case "binary": {
        if (node.op === "||") {
          const left = evalNode(node.left, scope);
          if (left === true) return true;
          const right = evalNode(node.right, scope);
          return Boolean(left) || Boolean(right);
        }
        if (node.op === "&&") {
          const left = evalNode(node.left, scope);
          if (!left) return false;
          const right = evalNode(node.right, scope);
          return Boolean(right);
        }

        const left = evalNode(node.left, scope);
        const right = evalNode(node.right, scope);

        switch (node.op) {
          case "==":
            return deepEquals(left, right);
          case "!=":
            return !deepEquals(left, right);
          case "in":
            if (Array.isArray(right)) return right.some((item) => deepEquals(left, item));
            if (isPlainRecord(right) && typeof left === "string") {
              return !FORBIDDEN_PROPS.has(left) && Object.prototype.hasOwnProperty.call(right, left);
            }
            if (typeof right === "string" && typeof left === "string") {
              return right.includes(left);
            }
            return false;
          case "<":
            return (left as number | string) < (right as number | string);
          case "<=":
            return (left as number | string) <= (right as number | string);
          case ">":
            return (left as number | string) > (right as number | string);
          case ">=":
            return (left as number | string) >= (right as number | string);
          case "+":
            if (typeof left === "string" || typeof right === "string") {
              return `${left ?? ""}${right ?? ""}`;
            }
            if (Array.isArray(left) && Array.isArray(right)) {
              return [...left, ...right];
            }
            return Number(left) + Number(right);
          case "-":
            return Number(left) - Number(right);
          case "*":
            return Number(left) * Number(right);
          case "/":
            if (Number(right) === 0) throw new CelSyntaxError("Division by zero");
            return Number(left) / Number(right);
          case "%":
            if (Number(right) === 0) throw new CelSyntaxError("Modulo by zero");
            return Number(left) % Number(right);
        }
      }

      case "call": {
        if (node.fn === "has") {
          if (node.args.length !== 1 || node.args[0]?.kind !== "member") {
            throw new CelSyntaxError("has() expects a single member-access argument like has(r.props.owner)");
          }
          const memberArg = node.args[0];
          const parent = evalNode(memberArg.target, scope);
          if (!isPlainRecord(parent) || FORBIDDEN_PROPS.has(memberArg.property)) return false;
          const v = parent[memberArg.property];
          return Object.prototype.hasOwnProperty.call(parent, memberArg.property) && v !== null && v !== undefined;
        }
        const evaluatedArgs = node.args.map((a) => evalNode(a, scope));
        switch (node.fn) {
          case "size":
            return computeSize(evaluatedArgs[0]);
          case "isEmpty":
            return computeIsEmpty(evaluatedArgs[0]);
          case "nonEmpty":
            return !computeIsEmpty(evaluatedArgs[0]);
          case "int":
            return Math.trunc(Number(evaluatedArgs[0] ?? 0));
          case "double":
            return Number(evaluatedArgs[0] ?? 0);
          case "string":
            return evaluatedArgs[0] == null ? "" : String(evaluatedArgs[0]);
          case "bool":
            return Boolean(evaluatedArgs[0]);
          default:
            throw new CelSyntaxError(`Unknown CEL function '${node.fn}'`);
        }
      }

      case "rcall": {
        // Comprehension macros: all, exists, exists_one, filter, map
        if (
          node.method === "all" ||
          node.method === "exists" ||
          node.method === "exists_one" ||
          node.method === "filter" ||
          node.method === "map"
        ) {
          if (node.args.length !== 2 || node.args[0]?.kind !== "id") {
            throw new CelSyntaxError(
              `${node.method}() expects (ident, predicate), e.g. rows.${node.method}(x, x.props.status == 'done')`,
            );
          }
          const iterVar = node.args[0].name;
          const bodyAst = node.args[1]!;
          const rawTarget = evalNode(node.target, scope);
          const list: unknown[] = Array.isArray(rawTarget)
            ? rawTarget
            : isPlainRecord(rawTarget)
              ? Object.keys(rawTarget)
              : [];

          if (node.method === "all") {
            for (const item of list) {
              if (evalNode(bodyAst, { ...scope, [iterVar]: item }) !== true) return false;
            }
            return true;
          }
          if (node.method === "exists") {
            for (const item of list) {
              if (evalNode(bodyAst, { ...scope, [iterVar]: item }) === true) return true;
            }
            return false;
          }
          if (node.method === "exists_one") {
            let matches = 0;
            for (const item of list) {
              if (evalNode(bodyAst, { ...scope, [iterVar]: item }) === true) matches += 1;
            }
            return matches === 1;
          }
          if (node.method === "filter") {
            return list.filter((item) => evalNode(bodyAst, { ...scope, [iterVar]: item }) === true);
          }
          return list.map((item) => evalNode(bodyAst, { ...scope, [iterVar]: item }));
        }

        const target = evalNode(node.target, scope);
        const evaluatedArgs = node.args.map((a) => evalNode(a, scope));
        switch (node.method) {
          case "size":
            return computeSize(target);
          case "isEmpty":
            return computeIsEmpty(target);
          case "nonEmpty":
            return !computeIsEmpty(target);
          case "contains":
            if (typeof target === "string") return target.includes(String(evaluatedArgs[0] ?? ""));
            if (Array.isArray(target)) return target.some((i) => deepEquals(i, evaluatedArgs[0]));
            return false;
          case "startsWith":
            return typeof target === "string" && target.startsWith(String(evaluatedArgs[0] ?? ""));
          case "endsWith":
            return typeof target === "string" && target.endsWith(String(evaluatedArgs[0] ?? ""));
          case "lowerAscii":
          case "toLowerCase":
            return typeof target === "string" ? target.toLowerCase() : "";
          case "trim":
            return typeof target === "string" ? target.trim() : "";
          default:
            throw new CelSyntaxError(`Unknown CEL receiver method '${node.method}'`);
        }
      }
    }
  }

  return evalNode(root, normalizedBase);
}

import type { CoordinationPredicate } from "./types/coordination.js";

export const MAX_COORDINATION_CEL_LENGTH = 2048;
export const MAX_COORDINATION_CEL_AST_DEPTH = 24;
export const MAX_COORDINATION_CEL_AST_NODES = 256;
export const MAX_COORDINATION_PREDICATE_DEPTH = 12;
export const MAX_COORDINATION_PREDICATE_NODES = 64;
export const MAX_COORDINATION_PREDICATE_JSON_BYTES = 65_536;

export interface CelAstInspection {
  depth: number;
  nodeCount: number;
  referencedRelationKeys: string[];
  referencedPropertyKeys: string[];
}

export class CoordinationCelValidationError extends Error {
  readonly code = "invalid_coordination_cel";
  constructor(message: string) {
    super(message);
    this.name = "CoordinationCelValidationError";
  }
}

const SUPPORTED_CEL_GLOBAL_FNS = new Set([
  "size",
  "count",
  "has",
  "nonEmpty",
  "isEmpty",
  "int",
  "double",
  "string",
  "bool",
]);

const SUPPORTED_CEL_COMPREHENSIONS = new Set(["all", "exists", "exists_one", "filter", "map"]);

// Regex matching (matches()) is intentionally omitted so evaluation stays strictly
// linear-time and non-backtracking on the single-threaded Node event loop.
const SUPPORTED_CEL_RECEIVER_METHODS = new Set([
  "all",
  "exists",
  "exists_one",
  "filter",
  "map",
  "size",
  "isEmpty",
  "nonEmpty",
  "contains",
  "startsWith",
  "endsWith",
  "lowerAscii",
  "toLowerCase",
  "trim",
]);

const NON_BOOLEAN_BINARY_OPS = new Set(["+", "-", "*", "/", "%"]);

export function inspectAndValidateCelExpression(expression: string): CelAstInspection {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new CoordinationCelValidationError("CEL expression must not be empty");
  }
  if (trimmed.length > MAX_COORDINATION_CEL_LENGTH) {
    throw new CoordinationCelValidationError(
      `CEL expression exceeds maximum length of ${MAX_COORDINATION_CEL_LENGTH} characters`,
    );
  }

  let ast: CelAstNode;
  try {
    ast = parseCelAst(trimmed);
  } catch (err) {
    const message = err instanceof CelSyntaxError ? err.message : err instanceof Error ? err.message : String(err);
    throw new CoordinationCelValidationError(`Invalid CEL syntax: ${message}`);
  }

  if (
    (ast.kind === "literal" && typeof ast.value !== "boolean") ||
    ast.kind === "list" ||
    ast.kind === "map" ||
    (ast.kind === "binary" && NON_BOOLEAN_BINARY_OPS.has(ast.op))
  ) {
    throw new CoordinationCelValidationError("CEL expression must evaluate to a boolean");
  }

  let maxDepth = 0;
  let nodeCount = 0;
  const relationKeys = new Set<string>();
  const propertyKeys = new Set<string>();

  const walk = (current: CelAstNode, depth: number, parent: CelAstNode | null) => {
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    if (depth > MAX_COORDINATION_CEL_AST_DEPTH) {
      throw new CoordinationCelValidationError(
        `CEL expression exceeds maximum AST depth of ${MAX_COORDINATION_CEL_AST_DEPTH}`,
      );
    }
    if (nodeCount > MAX_COORDINATION_CEL_AST_NODES) {
      throw new CoordinationCelValidationError(
        `CEL expression exceeds maximum AST node count of ${MAX_COORDINATION_CEL_AST_NODES}`,
      );
    }

    if (current.kind === "id" && current.name === "rel") {
      const usedAsStaticTarget =
        parent !== null &&
        ((parent.kind === "member" && parent.target === current) ||
          (parent.kind === "index" && parent.target === current));
      if (!usedAsStaticTarget) {
        throw new CoordinationCelValidationError(
          "Direct access to 'rel' map is not supported; access a named relation such as rel.items",
        );
      }
    }

    if (current.kind === "index") {
      const targetChain = extractCelMemberChain(current.target);
      if (targetChain) {
        const isRootBinding =
          targetChain.length === 1 &&
          (targetChain[0] === "rel" ||
            targetChain[0] === "r" ||
            targetChain[0] === "self" ||
            targetChain[0] === "record");
        const isPropsBinding =
          targetChain.length === 2 &&
          (targetChain[0] === "r" || targetChain[0] === "self" || targetChain[0] === "record") &&
          targetChain[1] === "props";
        if (
          (isRootBinding || isPropsBinding) &&
          !(current.index.kind === "literal" && typeof current.index.value === "string")
        ) {
          throw new CoordinationCelValidationError(
            "Dynamic relation or property indexing is not supported; use a static string key",
          );
        }
      }
    }

    if (current.kind === "call" && !SUPPORTED_CEL_GLOBAL_FNS.has(current.fn)) {
      throw new CoordinationCelValidationError(`Unknown CEL function '${current.fn}'`);
    }
    if (current.kind === "rcall") {
      if (!SUPPORTED_CEL_RECEIVER_METHODS.has(current.method)) {
        throw new CoordinationCelValidationError(
          `Unknown CEL receiver method '${current.method}'`,
        );
      }
      if (
        SUPPORTED_CEL_COMPREHENSIONS.has(current.method) &&
        (current.args.length !== 2 || current.args[0]?.kind !== "id")
      ) {
        throw new CoordinationCelValidationError(
          `${current.method}() expects (identifier, predicate)`,
        );
      }
    }

    const chain = extractCelMemberChain(current);
    if (chain) {
      if (chain[0] === "rel" && chain[1]) {
        relationKeys.add(chain[1]);
      }
      if ((chain[0] === "r" || chain[0] === "self" || chain[0] === "record") && chain[1] === "props" && chain[2]) {
        propertyKeys.add(chain[2]);
      }
    }

    for (const child of collectCelChildNodes(current)) {
      walk(child, depth + 1, current);
    }
  };

  walk(ast, 1, null);

  return {
    depth: maxDepth,
    nodeCount,
    referencedRelationKeys: Array.from(relationKeys),
    referencedPropertyKeys: Array.from(propertyKeys),
  };
}

export function validateCoordinationPredicate(
  predicate: CoordinationPredicate,
  depth = 1,
  budget: { nodes: number } = { nodes: 0 },
): void {
  if (depth === 1 && JSON.stringify(predicate).length > MAX_COORDINATION_PREDICATE_JSON_BYTES) {
    throw new CoordinationCelValidationError(
      `Predicate exceeds maximum serialized size of ${MAX_COORDINATION_PREDICATE_JSON_BYTES} bytes`,
    );
  }
  if (depth > MAX_COORDINATION_PREDICATE_DEPTH) {
    throw new CoordinationCelValidationError(
      `Predicate combinator nesting exceeds maximum depth of ${MAX_COORDINATION_PREDICATE_DEPTH}`,
    );
  }
  budget.nodes += 1;
  if (budget.nodes > MAX_COORDINATION_PREDICATE_NODES) {
    throw new CoordinationCelValidationError(
      `Predicate exceeds maximum of ${MAX_COORDINATION_PREDICATE_NODES} total nodes`,
    );
  }

  switch (predicate.kind) {
    case "record":
      inspectAndValidateCelExpression(predicate.cel);
      return;
    case "collection":
      inspectAndValidateCelExpression(predicate.cel);
      return;
    case "task":
      if (predicate.cel !== undefined) inspectAndValidateCelExpression(predicate.cel);
      return;
    case "requirement":
      if (!predicate.recordRequirementId.trim()) {
        throw new CoordinationCelValidationError("Requirement predicate requires recordRequirementId");
      }
      return;
    case "time":
      if (!predicate.notBefore && !predicate.afterRequirement) {
        throw new CoordinationCelValidationError("Time predicate must specify notBefore or afterRequirement");
      }
      if (predicate.notBefore && Number.isNaN(Date.parse(predicate.notBefore))) {
        throw new CoordinationCelValidationError(`Invalid ISO-8601 timestamp: ${predicate.notBefore}`);
      }
      return;
    case "all":
    case "any":
      if (predicate.predicates.length === 0) {
        throw new CoordinationCelValidationError(`'${predicate.kind}' predicate must contain at least 1 child`);
      }
      for (const child of predicate.predicates) validateCoordinationPredicate(child, depth + 1, budget);
      return;
    case "not":
      validateCoordinationPredicate(predicate.predicate, depth + 1, budget);
      return;
  }
}

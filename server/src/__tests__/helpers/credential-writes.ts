import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "vite";

type Table = "grants" | "connection";
type Node = { type: string; start: number; end: number; [key: string]: unknown };

const TABLES = new Map<string, Table>([["connectionGrants", "grants"], ["toolConnections", "connection"]]);
const TRANSACTIONS = new Set(["transaction", "writeToolConnectionHealthChange"]);
/** Helpers that lock rows, and whether they also check the connection's address. */
const HELPERS = new Map<string, { locks: Table[]; checksAddress: boolean }>([
  ["lockConnectionAddress", { locks: ["connection"], checksAddress: true }],
  ["lockConnectionForSignIn", { locks: ["connection"], checksAddress: true }],
  ["lockGrantsThenConnection", { locks: ["grants", "connection"], checksAddress: true }],
  ["destinationsAfterSettingsChange", { locks: ["connection"], checksAddress: true }],
  ["destinationsAfterReconnect", { locks: [], checksAddress: true }],
  ["lockToolConnectionRuntimeInputs", { locks: ["connection"], checksAddress: false }],
]);
const REFERENCES = new Set(["credentialRefs", "credentialSecretRefs"]);

const isNode = (value: unknown): value is Node => Boolean(value) && typeof (value as Node).type === "string";
const args = (call: Node) => call.arguments as Node[];
const identifier = (node: unknown) => isNode(node) && node.type === "Identifier" ? node.name as string : "";
const callName = (call: Node) => {
  const callee = call.callee as Node;
  return callee.type === "MemberExpression" ? identifier(callee.property) : identifier(callee);
};
const tableOf = (call: Node | undefined) => TABLES.get(identifier(call && args(call)[0]));

function walk(node: Node, visit: (node: Node, ancestors: Node[]) => void, ancestors: Node[] = []): void {
  visit(node, ancestors);
  const inner = [...ancestors, node];
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) walk(child, visit, inner);
  }
}

/** The calls of one query, such as select().from(table).where(...).for("update"), last call first. */
function chain(call: Node): Node[] {
  const calls = [call];
  for (let callee = call.callee as Node; callee.type === "MemberExpression" && (callee.object as Node).type === "CallExpression";) {
    calls.push(callee.object as Node);
    callee = (callee.object as Node).callee as Node;
  }
  return calls;
}
const inChain = (call: Node, names: string[]) => chain(call).find((item) => names.includes(callName(item)));

function enclosingFunction(ancestors: Node[]): string {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index]!;
    if (node.type === "FunctionDeclaration") return identifier(node.id);
    if (!/Function/.test(node.type)) continue;
    const parent = ancestors[index - 1];
    if (parent?.type === "Property") return identifier(parent.key);
    if (parent?.type === "VariableDeclarator") return identifier(parent.id);
  }
  return "module";
}

/** True when the written values name a credential reference, other than clearing it with []. */
function attachesCredential(call: Node): boolean {
  let found = false;
  for (const argument of args(call)) walk(argument, (node) => {
    if (node.type !== "Property" || !REFERENCES.has(identifier(node.key))) return;
    const value = node.value as Node;
    if (!(value.type === "ArrayExpression" && (value.elements as unknown[]).length === 0)) found = true;
  });
  return found;
}

function checksAddressBefore(transaction: Node, position: number): boolean {
  let checked = false;
  walk(transaction, (node) => {
    if (node.type === "CallExpression" && HELPERS.get(callName(node))?.checksAddress && node.start < position) checked = true;
  });
  return checked;
}

/** The first lock or write of each table, in source order. A lock that does not wait cannot deadlock. */
function lockOrder(transaction: Node): Table[] {
  const found: Array<{ position: number; locks: Table[] }> = [];
  walk(transaction, (node) => {
    if (node.type !== "CallExpression") return;
    const name = callName(node);
    const property = (node.callee as Node).property as Node | undefined;
    const position = property?.start ?? node.start;
    const helper = HELPERS.get(name);
    if (helper) found.push({ position, locks: helper.locks });
    const waits = !args(node)[1] || !JSON.stringify(args(node)[1]).includes("noWait");
    const table = name === "update" || name === "delete" ? tableOf(node)
      : name === "for" && waits ? tableOf(inChain(node, ["from"])) : undefined;
    if (table) found.push({ position, locks: [table] });
  });
  return [...new Set(found.sort((left, right) => left.position - right.position).flatMap((item) => item.locks))];
}

/**
 * Read the services and report each write that attaches a credential reference,
 * and the order in which each transaction locks grants and the connection. This
 * reads one function at a time: it does not follow a call into another function,
 * or a value that is built before the write.
 */
export function scanCredentialWrites(root: string) {
  const writes: Array<{ at: string; checked: boolean }> = [];
  const transactions: Array<{ at: string; order: Table[] }> = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const text = readFileSync(path.join(root, file), "utf8");
    if (!/connectionGrants|toolConnections/.test(text)) continue;
    const { program, errors } = parseSync(file, text);
    if (errors.length) throw new Error(`Could not read ${file}`);
    walk(program as unknown as Node, (node, ancestors) => {
      if (node.type !== "CallExpression") return;
      const name = callName(node);
      const at = `${file}:${enclosingFunction(ancestors)}`;
      if (TRANSACTIONS.has(name)) transactions.push({ at, order: lockOrder(node) });
      if ((name === "set" || name === "values") && tableOf(inChain(node, ["insert", "update"])) && attachesCredential(node)) {
        const enclosing = ancestors.filter((item) => item.type === "CallExpression" && TRANSACTIONS.has(callName(item)));
        writes.push({ at, checked: enclosing.some((item) => checksAddressBefore(item, node.end)) });
      }
    });
  }
  return { writes, transactions };
}

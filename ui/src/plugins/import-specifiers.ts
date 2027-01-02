/**
 * Finds and replaces the module specifiers in plugin UI bundle source.
 *
 * The plugin loader uses it to point bare imports such as `react` at the
 * host's shim modules before it imports a bundle from a blob URL.
 */

/**
 * Keywords after which a `/` starts a regular expression, not a division.
 */
const KEYWORDS_BEFORE_EXPRESSION = new Set([
  "await", "case", "delete", "do", "else", "extends", "in", "instanceof",
  "new", "of", "return", "throw", "typeof", "void", "yield",
]);

/** Keywords whose parenthesised head is followed by a statement, not a value. */
const KEYWORDS_WITH_HEAD = new Set(["if", "while", "for", "with"]);

function isIdentifierChar(char: string): boolean {
  return /[\w$]/.test(char) || char.charCodeAt(0) > 0x7f;
}

/** Index just past the string literal that opens at `start`. */
function skipStringLiteral(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote && source[i] !== "\n") {
    i += source[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

/** Index just past the regular expression literal that opens at `start`. */
function skipRegexLiteral(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length && source[i] !== "\n") {
    const char = source[i];
    if (char === "\\") { i += 2; continue; }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) break;
    i += 1;
  }
  i += 1;
  while (i < source.length && isIdentifierChar(source[i])) i += 1;
  return i;
}

/**
 * Scans template literal text from `start` (just past "`" or the "}" that
 * closes a substitution). Returns the index just past the closing "`", or
 * just past the "${" that opens the next substitution.
 */
function scanTemplateText(source: string, start: number): { end: number; substitution: boolean } {
  let i = start;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") { i += 2; continue; }
    if (char === "`") return { end: i + 1, substitution: false };
    if (char === "$" && source[i + 1] === "{") return { end: i + 2, substitution: true };
    i += 1;
  }
  return { end: i, substitution: false };
}

/**
 * Replace the module specifiers of an ESM source string. Handles plain and
 * minified bundles (`}from"react"`, `import"react"`), including re-exports
 * (`export { ... } from "react"`).
 *
 * A small tokenizer finds the specifiers: only a string literal that follows
 * the `from` or `import` keyword in code is one. Text inside strings,
 * template literals, comments and regular expressions is left as it is.
 *
 * @param replacementFor - Returns the new specifier, or `undefined` to keep
 *   the specifier as it is.
 */
export function rewriteImportSpecifiers(
  source: string,
  replacementFor: (specifier: string) => string | undefined,
): string {
  let output = "";
  let copiedUpTo = 0;
  let i = 0;
  // Whether a `/` here would start a regular expression rather than divide.
  let slashStartsRegex = true;
  // The keyword just before this point, when it can introduce a specifier.
  let specifierKeyword = false;
  // Whether the previous token is a keyword that takes a parenthesised head.
  let headKeyword = false;
  // Whether the previous token makes the next word a property name: `.`, `?.`
  // or the `#` of a private name, but not `...`.
  let beforeProperty = false;
  // For each open "(", whether it opens such a head.
  const parenIsHead: boolean[] = [];
  let braceDepth = 0;
  // The brace depth at which each open template substitution started.
  const substitutionDepths: number[] = [];

  const resumeTemplate = (from: number) => {
    const { end, substitution } = scanTemplateText(source, from);
    if (substitution) {
      substitutionDepths.push(braceDepth);
      slashStartsRegex = true;
    } else {
      slashStartsRegex = false;
    }
    specifierKeyword = false;
    i = end;
  };

  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];

    if (/\s/.test(char)) { i += 1; continue; }
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = skipStringLiteral(source, i);
      const replacement = specifierKeyword ? replacementFor(source.slice(i + 1, end - 1)) : undefined;
      if (replacement !== undefined) {
        output += source.slice(copiedUpTo, i + 1) + replacement;
        copiedUpTo = end - 1;
      }
      i = end;
      slashStartsRegex = false;
      specifierKeyword = false;
      continue;
    }
    if (char === "`") { resumeTemplate(i + 1); continue; }
    if (char === "/" && slashStartsRegex) {
      i = skipRegexLiteral(source, i);
      slashStartsRegex = false;
      specifierKeyword = false;
      continue;
    }
    if (isIdentifierChar(char)) {
      const start = i;
      while (i < source.length && isIdentifierChar(source[i])) i += 1;
      const word = source.slice(start, i);
      const isProperty = beforeProperty;
      beforeProperty = false;
      specifierKeyword = !isProperty && (word === "from" || word === "import");
      slashStartsRegex = !isProperty && KEYWORDS_BEFORE_EXPRESSION.has(word);
      // `for await (` keeps the head of the `for`.
      headKeyword = !isProperty && (KEYWORDS_WITH_HEAD.has(word) || (headKeyword && word === "await"));
      continue;
    }
    if (char === "}" && substitutionDepths.at(-1) === braceDepth) {
      substitutionDepths.pop();
      resumeTemplate(i + 1);
      continue;
    }
    if ((char === "+" || char === "-") && next === char) {
      // `++` and `--` leave the slash state as it was: after a postfix
      // `a++` a slash divides.
      i += 2;
      specifierKeyword = false;
      continue;
    }
    if (char === "{") braceDepth += 1;
    if (char === "}") braceDepth -= 1;
    if (char === "(") parenIsHead.push(headKeyword);
    headKeyword = false;
    beforeProperty = char === "#" || (char === "." && source[i - 1] !== ".");
    // After `]` a slash divides. After `)` it divides too, unless the `)`
    // closes the head of an `if`, `while`, `for` or `with`. After `}` it
    // usually follows a block, so it starts a regular expression.
    slashStartsRegex = char === ")" ? parenIsHead.pop() === true : char !== "]";
    specifierKeyword = false;
    i += 1;
  }

  return output + source.slice(copiedUpTo);
}

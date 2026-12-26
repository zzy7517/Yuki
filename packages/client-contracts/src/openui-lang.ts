/**
 * Zero-dependency OpenUI Lang 1.0/1.1 streaming parser, reactive evaluator,
 * and Yuki ADE component catalog shared between Host validation/prompting
 * and Client native `nsh` rendering.
 *
 * Hard safety bounds (no stack overflow, no exponential DAG blowup):
 * - `MAX_TOKENS`, `MAX_STATEMENTS`, `MAX_PARSE_DEPTH`, `MAX_EVAL_DEPTH`, `MAX_ELEMENTS`
 * - Per-pass binding memoization turns diamond DAG references into O(N).
 */

/* ------------------------------------------------------------------ Types */

export type OpenUiTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface OpenUiPropSpec {
  readonly name: string;
  readonly type: string;
  readonly required?: boolean;
  readonly defaultValue?: unknown;
  readonly description?: string;
}

export interface OpenUiComponentSpec {
  readonly name: string;
  readonly description: string;
  readonly props: readonly OpenUiPropSpec[];
}

export interface OpenUiLibrarySpec {
  readonly id: string;
  readonly version: string;
  readonly root: string;
  readonly components: readonly OpenUiComponentSpec[];
}

export interface OpenUiDiagnostic {
  readonly line: number;
  readonly code:
    | "syntax"
    | "unknown-component"
    | "missing-prop"
    | "no-root"
    | "cycle"
    | "limit";
  readonly message: string;
}

export interface OpenUiAction {
  readonly kind: "action";
  readonly name: string;
  readonly args: readonly unknown[];
}

export interface OpenUiElement {
  readonly kind: "element";
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly line: number;
  readonly partial?: boolean;
}

export type OpenUiValue =
  | null
  | boolean
  | number
  | string
  | OpenUiAction
  | OpenUiElement
  | readonly OpenUiValue[]
  | { readonly [key: string]: OpenUiValue };

/* ----------------------------------------------------------------- Bounds */

export const MAX_OPENUI_TOKENS = 20_000;
export const MAX_OPENUI_STATEMENTS = 500;
export const MAX_OPENUI_PARSE_DEPTH = 48;
export const MAX_OPENUI_EVAL_DEPTH = 32;
export const MAX_OPENUI_ELEMENTS = 400;

/* ------------------------------------------------------------ AST & Lexer */

type TokenKind =
  | "ident"
  | "state"
  | "fn"
  | "string"
  | "number"
  | "op"
  | "punct"
  | "newline"
  | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly line: number;
  readonly unterminated?: boolean;
}

type Expr =
  | {
      readonly kind: "literal";
      readonly value: null | boolean | number | string;
      readonly line: number;
      readonly partial?: boolean;
    }
  | { readonly kind: "ref"; readonly name: string; readonly line: number }
  | { readonly kind: "state"; readonly name: string; readonly line: number }
  | {
      readonly kind: "call";
      readonly name: string;
      readonly args: readonly Expr[];
      readonly line: number;
      readonly partial?: boolean;
    }
  | {
      readonly kind: "fn";
      readonly name: string;
      readonly args: readonly Expr[];
      readonly line: number;
      readonly partial?: boolean;
    }
  | {
      readonly kind: "array";
      readonly items: readonly Expr[];
      readonly line: number;
      readonly partial?: boolean;
    }
  | {
      readonly kind: "object";
      readonly entries: readonly {
        readonly key: string;
        readonly value: Expr;
      }[];
      readonly line: number;
      readonly partial?: boolean;
    }
  | {
      readonly kind: "unary";
      readonly op: "!" | "-";
      readonly operand: Expr;
      readonly line: number;
    }
  | {
      readonly kind: "binary";
      readonly op: string;
      readonly left: Expr;
      readonly right: Expr;
      readonly line: number;
    }
  | {
      readonly kind: "ternary";
      readonly test: Expr;
      readonly consequent: Expr;
      readonly alternate: Expr;
      readonly line: number;
    }
  | {
      readonly kind: "member";
      readonly object: Expr;
      readonly property: string;
      readonly line: number;
    }
  | {
      readonly kind: "index";
      readonly object: Expr;
      readonly index: Expr;
      readonly line: number;
    };

export interface OpenUiStatement {
  readonly target: string;
  readonly isState: boolean;
  readonly expr: Expr;
  readonly line: number;
}

export interface OpenUiProgram {
  readonly statements: readonly OpenUiStatement[];
  readonly diagnostics: readonly OpenUiDiagnostic[];
}

export interface OpenUiEvalResult {
  readonly root: OpenUiElement | null;
  readonly state: Readonly<Record<string, unknown>>;
  readonly diagnostics: readonly OpenUiDiagnostic[];
  readonly unresolvedRefs: readonly string[];
  readonly elementCount: number;
}

const STATEMENT_START = /^(?:\$?[a-zA-Z_][a-zA-Z0-9_]*)\s*=/u;
const HEX_FOUR = /^[0-9a-fA-F]{4}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Prepare raw model output: strip `]]>openui:` wrappers, extract fenced
 * OpenUI blocks if present, and strip `//` / `#` comments outside strings.
 */
export function extractOpenUiSource(raw: string): string {
  const normalized = raw.replaceAll(/\r\n?/gu, "\n");
  const lines = normalized
    .split("\n")
    .filter((line) => !line.startsWith("]]>openui:"));

  const fencedBlocks: string[] = [];
  const outsideLines: string[] = [];
  let inFence = false;
  let skipFence = false;
  let currentBlock: string[] = [];

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      const rest = trimmed.slice(3);
      if (!inFence && rest.includes("```")) {
        outsideLines.push(line);
        continue;
      }
      if (!inFence) {
        inFence = true;
        const firstSpace = rest.search(/\s/u);
        const tag = (firstSpace === -1 ? rest : rest.slice(0, firstSpace))
          .trim()
          .toLowerCase();
        skipFence = tag === "openui-js" || tag === "js" || tag === "javascript";
        currentBlock = [];
        const inlineCode =
          firstSpace === -1 ? "" : rest.slice(firstSpace).trim();
        if (!skipFence && inlineCode !== "") {
          currentBlock.push(inlineCode);
        }
      } else {
        if (!skipFence && currentBlock.length > 0) {
          fencedBlocks.push(currentBlock.join("\n"));
        }
        inFence = false;
        skipFence = false;
        currentBlock = [];
      }
      continue;
    }
    if (inFence) {
      if (!skipFence) {
        currentBlock.push(line);
      }
    } else {
      outsideLines.push(line);
    }
  }
  if (inFence && !skipFence && currentBlock.length > 0) {
    fencedBlocks.push(currentBlock.join("\n"));
  }

  const hasStatement = (text: string): boolean =>
    text.split("\n").some((line) => {
      const t = line.trim();
      if (t === "" || t.startsWith("//") || t.startsWith("#")) {
        return false;
      }
      return STATEMENT_START.test(t);
    });

  const picked = fencedBlocks.some(hasStatement)
    ? fencedBlocks.filter(hasStatement).join("\n")
    : outsideLines.join("\n");

  return stripComments(picked);
}

function stripComments(source: string): string {
  // Fast path: skip scanning entirely when no comment introducer exists.
  if (!source.includes("//") && !source.includes("#")) {
    return source;
  }
  let chunks: string[] | null = null;
  let segStart = 0;
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if ((ch === "/" && source[i + 1] === "/") || ch === "#") {
      chunks ??= [];
      if (i > segStart) {
        chunks.push(source.slice(segStart, i));
      }
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      segStart = i;
      continue;
    }
    i += 1;
  }
  if (chunks === null) {
    return source;
  }
  if (segStart < source.length) {
    chunks.push(source.slice(segStart));
  }
  return chunks.join("");
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function tokenize(source: string): { tokens: Token[]; truncated: boolean } {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let truncated = false;

  const prevIsValue = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) {
      return false;
    }
    if (
      prev.kind === "ident" ||
      prev.kind === "state" ||
      prev.kind === "string" ||
      prev.kind === "number"
    ) {
      return true;
    }
    return prev.kind === "punct" && (prev.value === ")" || prev.value === "]");
  };

  while (i < source.length) {
    if (tokens.length >= MAX_OPENUI_TOKENS) {
      truncated = true;
      break;
    }
    const ch = source[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "newline", value: "\n", line });
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let segStart = i;
      let parts: string[] | null = null;
      let closed = false;
      while (i < source.length) {
        const c = source[i] ?? "";
        if (c === "\\") {
          parts ??= [];
          if (i > segStart) {
            parts.push(source.slice(segStart, i));
          }
          const esc = source[i + 1];
          if (esc === undefined) {
            i += 1;
            segStart = i;
            break;
          }
          if (esc === "n") {
            parts.push("\n");
          } else if (esc === "t") {
            parts.push("\t");
          } else if (esc === "r") {
            parts.push("\r");
          } else if (esc === quote) {
            parts.push(quote);
          } else if (esc === "\\") {
            parts.push("\\");
          } else if (quote === '"' && esc === "u" && i + 5 < source.length) {
            const hex = source.slice(i + 2, i + 6);
            if (HEX_FOUR.test(hex)) {
              parts.push(String.fromCodePoint(Number.parseInt(hex, 16)));
              i += 6;
              segStart = i;
              continue;
            }
            parts.push(esc);
          } else {
            parts.push(esc);
          }
          i += 2;
          segStart = i;
          continue;
        }
        if (c === quote) {
          closed = true;
          const end = i;
          i += 1;
          const val =
            parts === null
              ? source.slice(segStart, end)
              : (end > segStart && parts.push(source.slice(segStart, end)),
                parts.join(""));
          tokens.push({
            kind: "string",
            value: val,
            line: startLine,
          });
          segStart = -1;
          break;
        }
        if (c === "\n") {
          line += 1;
        }
        i += 1;
      }
      if (!closed && segStart !== -1) {
        const val =
          parts === null
            ? source.slice(segStart, i)
            : (i > segStart && parts.push(source.slice(segStart, i)),
              parts.join(""));
        tokens.push({
          kind: "string",
          value: val,
          line: startLine,
          unterminated: true,
        });
      }
      continue;
    }
    const next = source[i + 1] ?? "";
    if (isDigit(ch) || (ch === "-" && isDigit(next) && !prevIsValue())) {
      const start = i;
      if (ch === "-") {
        i += 1;
      }
      while (i < source.length && isDigit(source[i] ?? "")) {
        i += 1;
      }
      if (source[i] === "." && isDigit(source[i + 1] ?? "")) {
        i += 1;
        while (i < source.length && isDigit(source[i] ?? "")) {
          i += 1;
        }
      }
      if (source[i] === "e" || source[i] === "E") {
        i += 1;
        if (source[i] === "+" || source[i] === "-") {
          i += 1;
        }
        while (i < source.length && isDigit(source[i] ?? "")) {
          i += 1;
        }
      }
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }
    if ((ch === "$" || ch === "@") && isIdentStart(next)) {
      const start = i;
      i += 2;
      while (i < source.length && isIdentPart(source[i] ?? "")) {
        i += 1;
      }
      tokens.push({
        kind: ch === "$" ? "state" : "fn",
        value: source.slice(start, i),
        line,
      });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && isIdentPart(source[i] ?? "")) {
        i += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }
    const two = ch + next;
    if (
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||"
    ) {
      tokens.push({ kind: "op", value: two, line });
      i += 2;
      continue;
    }
    if (ch === "&") {
      tokens.push({ kind: "op", value: "&&", line });
      i += 1;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "op", value: "||", line });
      i += 1;
      continue;
    }
    if ("=+-*/%<>!?".includes(ch)) {
      tokens.push({ kind: "op", value: ch, line });
      i += 1;
      continue;
    }
    if ("()[]:{},.".includes(ch)) {
      tokens.push({ kind: "punct", value: ch, line });
      i += 1;
      continue;
    }
    i += 1;
  }

  tokens.push({ kind: "eof", value: "", line });
  return { tokens, truncated };
}

class Parser {
  readonly #tokens: readonly Token[];
  readonly #diagnostics: OpenUiDiagnostic[] = [];
  readonly #streaming: boolean;
  #pos = 0;
  #depth = 0;

  constructor(
    tokens: readonly Token[],
    streaming: boolean,
    truncated: boolean,
  ) {
    this.#tokens = tokens;
    this.#streaming = streaming;
    if (truncated) {
      this.#diagnostics.push({
        line: tokens[tokens.length - 1]?.line ?? 1,
        code: "limit",
        message: `Program exceeded ${String(MAX_OPENUI_TOKENS)} tokens.`,
      });
    }
  }

  parseProgram(): OpenUiProgram {
    const statements: OpenUiStatement[] = [];
    this.#skipNewlines();
    while (!this.#at("eof")) {
      if (statements.length >= MAX_OPENUI_STATEMENTS) {
        this.#diagnostics.push({
          line: this.#peek().line,
          code: "limit",
          message: `Program exceeded ${String(MAX_OPENUI_STATEMENTS)} statements.`,
        });
        break;
      }
      const stmt = this.#parseStatement();
      if (stmt) {
        statements.push(stmt);
      } else {
        while (!this.#at("newline") && !this.#at("eof")) {
          this.#pos += 1;
        }
      }
      this.#skipNewlines();
    }
    return { statements, diagnostics: this.#diagnostics };
  }

  #peek(offset = 0): Token {
    return (
      this.#tokens[this.#pos + offset] ??
      this.#tokens[this.#tokens.length - 1] ?? {
        kind: "eof",
        value: "",
        line: 1,
      }
    );
  }

  #at(kind: TokenKind, value?: string): boolean {
    const tok = this.#peek();
    return tok.kind === kind && (value === undefined || tok.value === value);
  }

  #consume(): Token {
    const tok = this.#peek();
    if (tok.kind !== "eof") {
      this.#pos += 1;
    }
    return tok;
  }

  #skipNewlines(): void {
    while (this.#at("newline")) {
      this.#pos += 1;
    }
  }

  #parseStatement(): OpenUiStatement | null {
    const start = this.#peek();
    if (
      (start.kind === "ident" || start.kind === "state") &&
      this.#peek(1).kind === "op" &&
      this.#peek(1).value === "="
    ) {
      this.#consume();
      this.#consume();
      this.#skipNewlines();
      if (this.#at("eof")) {
        if (!this.#streaming) {
          this.#diagnostics.push({
            line: start.line,
            code: "syntax",
            message: `Expected expression after "${start.value} =".`,
          });
        }
        return null;
      }
      const expr = this.#parseExpr();
      if (!expr) {
        return null;
      }
      return {
        target: start.value,
        isState: start.kind === "state",
        expr,
        line: start.line,
      };
    }
    if (!this.#streaming) {
      this.#diagnostics.push({
        line: start.line,
        code: "syntax",
        message: `Unexpected token "${start.value}" at start of statement.`,
      });
    }
    return null;
  }

  #parseExpr(): Expr | null {
    if (this.#depth >= MAX_OPENUI_PARSE_DEPTH) {
      this.#diagnostics.push({
        line: this.#peek().line,
        code: "limit",
        message: `Expression nesting exceeded ${String(MAX_OPENUI_PARSE_DEPTH)} levels.`,
      });
      return null;
    }
    this.#depth += 1;
    try {
      return this.#parseTernary();
    } finally {
      this.#depth -= 1;
    }
  }

  #parseTernary(): Expr | null {
    const test = this.#parseBinary(0);
    if (!test) {
      return null;
    }
    if (this.#at("op", "?")) {
      const q = this.#consume();
      this.#skipNewlines();
      const consequent = this.#parseExpr();
      if (!consequent) {
        return test;
      }
      this.#skipNewlines();
      if (!this.#at("punct", ":")) {
        if (!this.#streaming) {
          this.#diagnostics.push({
            line: q.line,
            code: "syntax",
            message: 'Expected ":" in ternary expression.',
          });
        }
        return consequent;
      }
      this.#consume();
      this.#skipNewlines();
      const alternate = this.#parseExpr();
      if (!alternate) {
        return consequent;
      }
      return { kind: "ternary", test, consequent, alternate, line: q.line };
    }
    return test;
  }

  #parseBinary(level: number): Expr | null {
    const levels: readonly (readonly string[])[] = [
      ["||"],
      ["&&"],
      ["==", "!="],
      ["<", "<=", ">", ">="],
      ["+", "-"],
      ["*", "/", "%"],
    ];
    const ops = levels[level];
    if (!ops) {
      return this.#parseUnary();
    }
    let left = this.#parseBinary(level + 1);
    if (!left) {
      return null;
    }
    while (this.#peek().kind === "op" && ops.includes(this.#peek().value)) {
      const op = this.#consume();
      this.#skipNewlines();
      const right = this.#parseBinary(level + 1);
      if (!right) {
        break;
      }
      left = { kind: "binary", op: op.value, left, right, line: op.line };
    }
    return left;
  }

  #parseUnary(): Expr | null {
    if (this.#at("op", "!") || this.#at("op", "-")) {
      const op = this.#consume();
      const operand = this.#parseExpr();
      if (!operand) {
        return null;
      }
      return {
        kind: "unary",
        op: op.value === "!" ? "!" : "-",
        operand,
        line: op.line,
      };
    }
    return this.#parsePostfix();
  }

  #parsePostfix(): Expr | null {
    let expr = this.#parsePrimary();
    if (!expr) {
      return null;
    }
    while (true) {
      if (this.#at("punct", ".")) {
        const dot = this.#consume();
        const prop = this.#peek();
        if (prop.kind !== "ident") {
          break;
        }
        this.#consume();
        expr = {
          kind: "member",
          object: expr,
          property: prop.value,
          line: dot.line,
        };
        continue;
      }
      if (this.#at("punct", "[")) {
        const bracket = this.#consume();
        const idx = this.#parseExpr();
        if (!idx) {
          break;
        }
        if (this.#at("punct", "]")) {
          this.#consume();
        }
        expr = { kind: "index", object: expr, index: idx, line: bracket.line };
        continue;
      }
      break;
    }
    return expr;
  }

  #parseArgList(closeChar: ")" | "]"): { args: Expr[]; partial: boolean } {
    const args: Expr[] = [];
    this.#skipNewlines();
    let partial = false;
    while (!this.#at("punct", closeChar) && !this.#at("eof")) {
      const item = this.#parseExpr();
      if (!item) {
        break;
      }
      args.push(item);
      this.#skipNewlines();
      if (this.#at("punct", ",")) {
        this.#consume();
        this.#skipNewlines();
      } else {
        break;
      }
    }
    if (this.#at("punct", closeChar)) {
      this.#consume();
    } else {
      partial = true;
      if (!this.#streaming) {
        this.#diagnostics.push({
          line: this.#peek().line,
          code: "syntax",
          message: `Unclosed "${closeChar === ")" ? "(" : "["}".`,
        });
      }
    }
    return { args, partial };
  }

  #parsePrimary(): Expr | null {
    const tok = this.#peek();
    if (tok.kind === "string") {
      this.#consume();
      return {
        kind: "literal",
        value: tok.value,
        line: tok.line,
        ...(tok.unterminated ? { partial: true } : {}),
      };
    }
    if (tok.kind === "number") {
      this.#consume();
      const num = Number(tok.value);
      if (!Number.isFinite(num)) {
        if (!this.#streaming) {
          this.#diagnostics.push({
            line: tok.line,
            code: "syntax",
            message: `Invalid number "${tok.value}".`,
          });
        }
        return { kind: "literal", value: null, line: tok.line };
      }
      return { kind: "literal", value: num, line: tok.line };
    }
    if (tok.kind === "state") {
      this.#consume();
      return { kind: "state", name: tok.value, line: tok.line };
    }
    if (tok.kind === "fn") {
      this.#consume();
      if (this.#at("punct", "(")) {
        this.#consume();
        const { args, partial } = this.#parseArgList(")");
        return {
          kind: "fn",
          name: tok.value,
          args,
          line: tok.line,
          ...(partial ? { partial: true } : {}),
        };
      }
      return { kind: "fn", name: tok.value, args: [], line: tok.line };
    }
    if (tok.kind === "ident") {
      this.#consume();
      if (tok.value === "true") {
        return { kind: "literal", value: true, line: tok.line };
      }
      if (tok.value === "false") {
        return { kind: "literal", value: false, line: tok.line };
      }
      if (tok.value === "null") {
        return { kind: "literal", value: null, line: tok.line };
      }
      if (this.#at("punct", "(")) {
        this.#consume();
        const { args, partial } = this.#parseArgList(")");
        return {
          kind: "call",
          name: tok.value,
          args,
          line: tok.line,
          ...(partial ? { partial: true } : {}),
        };
      }
      return { kind: "ref", name: tok.value, line: tok.line };
    }
    if (tok.kind === "punct" && tok.value === "(") {
      this.#consume();
      this.#skipNewlines();
      const inner = this.#parseExpr();
      this.#skipNewlines();
      if (this.#at("punct", ")")) {
        this.#consume();
      }
      return inner;
    }
    if (tok.kind === "punct" && tok.value === "[") {
      this.#consume();
      const { args, partial } = this.#parseArgList("]");
      return {
        kind: "array",
        items: args,
        line: tok.line,
        ...(partial ? { partial: true } : {}),
      };
    }
    if (tok.kind === "punct" && tok.value === "{") {
      this.#consume();
      const entries: { key: string; value: Expr }[] = [];
      let partial = false;
      this.#skipNewlines();
      while (!this.#at("punct", "}") && !this.#at("eof")) {
        const keyTok = this.#peek();
        if (keyTok.kind !== "ident" && keyTok.kind !== "string") {
          break;
        }
        this.#consume();
        this.#skipNewlines();
        if (!this.#at("punct", ":")) {
          break;
        }
        this.#consume();
        this.#skipNewlines();
        const val = this.#parseExpr();
        if (!val) {
          break;
        }
        entries.push({ key: keyTok.value, value: val });
        this.#skipNewlines();
        if (this.#at("punct", ",")) {
          this.#consume();
          this.#skipNewlines();
        } else {
          break;
        }
      }
      if (this.#at("punct", "}")) {
        this.#consume();
      } else {
        partial = true;
      }
      return {
        kind: "object",
        entries,
        line: tok.line,
        ...(partial ? { partial: true } : {}),
      };
    }
    return null;
  }
}

export function parseOpenUiLang(
  raw: string,
  options?: { readonly streaming?: boolean },
): OpenUiProgram {
  const source = extractOpenUiSource(raw);
  const { tokens, truncated } = tokenize(source);
  const parser = new Parser(tokens, options?.streaming ?? false, truncated);
  return parser.parseProgram();
}

/* --------------------------------------------------------------- Evaluator */

const ACTION_FUNCTIONS = new Set([
  "@Set",
  "@Toggle",
  "@Reset",
  "@Run",
  "@OpenDiff",
  "@OpenFile",
  "@ToAssistant",
  "@Copy",
  "@OpenUrl",
]);

export function isOpenUiElement(value: unknown): value is OpenUiElement {
  return (
    isRecord(value) &&
    value.kind === "element" &&
    typeof value.type === "string"
  );
}

export function isOpenUiAction(value: unknown): value is OpenUiAction {
  return (
    isRecord(value) &&
    value.kind === "action" &&
    typeof value.name === "string" &&
    Array.isArray(value.args)
  );
}

function asNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: number[] = [];
  for (const item of value) {
    if (typeof item === "number" && Number.isFinite(item)) {
      out.push(item);
    }
  }
  return out;
}

function evalBuiltinFn(name: string, args: readonly unknown[]): unknown {
  switch (name) {
    case "@Count": {
      const first = args[0];
      if (Array.isArray(first)) {
        return first.length;
      }
      if (typeof first === "string") {
        return first.length;
      }
      if (isRecord(first)) {
        return Object.keys(first).length;
      }
      return 0;
    }
    case "@First":
      return Array.isArray(args[0]) ? (args[0][0] ?? null) : null;
    case "@Last":
      return Array.isArray(args[0])
        ? (args[0][args[0].length - 1] ?? null)
        : null;
    case "@Sum":
      return asNumbers(args[0]).reduce((acc, n) => acc + n, 0);
    case "@Avg": {
      const nums = asNumbers(args[0]);
      return nums.length === 0
        ? 0
        : nums.reduce((acc, n) => acc + n, 0) / nums.length;
    }
    case "@Min": {
      const nums = asNumbers(args[0]);
      return nums.length === 0 ? null : Math.min(...nums);
    }
    case "@Max": {
      const nums = asNumbers(args[0]);
      return nums.length === 0 ? null : Math.max(...nums);
    }
    case "@Round": {
      const n = typeof args[0] === "number" ? args[0] : Number.NaN;
      const digits = typeof args[1] === "number" ? args[1] : 0;
      if (!Number.isFinite(n)) {
        return null;
      }
      const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(digits)));
      return Math.round(n * factor) / factor;
    }
    case "@Abs":
      return typeof args[0] === "number" ? Math.abs(args[0]) : null;
    case "@Floor":
      return typeof args[0] === "number" ? Math.floor(args[0]) : null;
    case "@Ceil":
      return typeof args[0] === "number" ? Math.ceil(args[0]) : null;
    case "@Includes": {
      const target = args[0];
      const needle = args[1];
      if (Array.isArray(target)) {
        return target.includes(needle);
      }
      if (typeof target === "string" && typeof needle === "string") {
        return target.includes(needle);
      }
      return false;
    }
    case "@Join": {
      const list = Array.isArray(args[0]) ? args[0] : [];
      const sep = typeof args[1] === "string" ? args[1] : ", ";
      return list.map((v) => String(v ?? "")).join(sep);
    }
    case "@Default":
      return args[0] === null || args[0] === undefined || args[0] === ""
        ? (args[1] ?? null)
        : args[0];
    case "@Filter": {
      const list = args[0];
      const field = args[1];
      const expected = args[2];
      if (!Array.isArray(list)) {
        return [];
      }
      if (typeof field !== "string") {
        return list.filter(Boolean);
      }
      return list.filter((item) => {
        if (!isRecord(item)) {
          return false;
        }
        const val = item[field];
        return expected === undefined ? Boolean(val) : val === expected;
      });
    }
    case "@Sort": {
      const list = args[0];
      const field = args[1];
      const dir = args[2] === "desc" ? -1 : 1;
      if (!Array.isArray(list)) {
        return [];
      }
      return [...list].sort((a, b) => {
        const av = typeof field === "string" && isRecord(a) ? a[field] : a;
        const bv = typeof field === "string" && isRecord(b) ? b[field] : b;
        if (typeof av === "number" && typeof bv === "number") {
          return (av - bv) * dir;
        }
        return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
      });
    }
    default:
      return null;
  }
}

export function evaluateOpenUiProgram(
  program: OpenUiProgram,
  library: OpenUiLibrarySpec,
  options?: {
    readonly stateOverrides?: Readonly<Record<string, unknown>>;
    readonly streaming?: boolean;
  },
): OpenUiEvalResult {
  const streaming = options?.streaming ?? false;
  const diagnostics: OpenUiDiagnostic[] = [...program.diagnostics];
  const unresolvedSet = new Set<string>();

  const componentMap = new Map<string, OpenUiComponentSpec>();
  for (const comp of library.components) {
    componentMap.set(comp.name, comp);
  }

  const bindings = new Map<string, OpenUiStatement>();
  const stateDecls = new Map<string, OpenUiStatement>();
  for (const stmt of program.statements) {
    if (stmt.isState) {
      stateDecls.set(stmt.target, stmt);
    } else {
      bindings.set(stmt.target, stmt);
    }
  }

  const state: Record<string, unknown> = {};
  const visiting = new Set<string>();
  const bindingCache = new Map<string, unknown>();
  let elementCount = 0;
  let limitReported = false;

  const evalExpr = (expr: Expr, depth: number): unknown => {
    if (depth > MAX_OPENUI_EVAL_DEPTH) {
      if (!limitReported) {
        limitReported = true;
        diagnostics.push({
          line: expr.line,
          code: "limit",
          message: `Evaluation depth exceeded ${String(MAX_OPENUI_EVAL_DEPTH)} levels.`,
        });
      }
      return null;
    }

    switch (expr.kind) {
      case "literal":
        return expr.value;
      case "state":
        return expr.name in state ? state[expr.name] : null;
      case "ref": {
        if (bindingCache.has(expr.name)) {
          return bindingCache.get(expr.name);
        }
        const stmt = bindings.get(expr.name);
        if (!stmt) {
          unresolvedSet.add(expr.name);
          return null;
        }
        if (visiting.has(expr.name)) {
          diagnostics.push({
            line: expr.line,
            code: "cycle",
            message: `Cyclic reference to "${expr.name}".`,
          });
          return null;
        }
        visiting.add(expr.name);
        const value = evalExpr(stmt.expr, depth + 1);
        visiting.delete(expr.name);
        bindingCache.set(expr.name, value);
        return value;
      }
      case "array":
        return expr.items
          .map((item) => evalExpr(item, depth + 1))
          .filter((item) => item !== undefined);
      case "object": {
        const out: Record<string, unknown> = {};
        for (const entry of expr.entries) {
          out[entry.key] = evalExpr(entry.value, depth + 1);
        }
        return out;
      }
      case "unary": {
        const v = evalExpr(expr.operand, depth + 1);
        if (expr.op === "!") {
          return !v;
        }
        return typeof v === "number" ? -v : null;
      }
      case "binary": {
        if (expr.op === "&&") {
          const l = evalExpr(expr.left, depth + 1);
          return Boolean(l) ? evalExpr(expr.right, depth + 1) : l;
        }
        if (expr.op === "||") {
          const l = evalExpr(expr.left, depth + 1);
          return Boolean(l) ? l : evalExpr(expr.right, depth + 1);
        }
        const l = evalExpr(expr.left, depth + 1);
        const r = evalExpr(expr.right, depth + 1);
        switch (expr.op) {
          case "==":
            return l === r;
          case "!=":
            return l !== r;
          case "<":
            return typeof l === "number" && typeof r === "number"
              ? l < r
              : String(l ?? "") < String(r ?? "");
          case "<=":
            return typeof l === "number" && typeof r === "number"
              ? l <= r
              : String(l ?? "") <= String(r ?? "");
          case ">":
            return typeof l === "number" && typeof r === "number"
              ? l > r
              : String(l ?? "") > String(r ?? "");
          case ">=":
            return typeof l === "number" && typeof r === "number"
              ? l >= r
              : String(l ?? "") >= String(r ?? "");
          case "+":
            return typeof l === "number" && typeof r === "number"
              ? l + r
              : `${String(l ?? "")}${String(r ?? "")}`;
          case "-":
            return typeof l === "number" && typeof r === "number"
              ? l - r
              : null;
          case "*":
            return typeof l === "number" && typeof r === "number"
              ? l * r
              : null;
          case "/":
            return typeof l === "number" && typeof r === "number" && r !== 0
              ? l / r
              : null;
          case "%":
            return typeof l === "number" && typeof r === "number" && r !== 0
              ? l % r
              : null;
          default:
            return null;
        }
      }
      case "ternary":
        return Boolean(evalExpr(expr.test, depth + 1))
          ? evalExpr(expr.consequent, depth + 1)
          : evalExpr(expr.alternate, depth + 1);
      case "member": {
        const obj = evalExpr(expr.object, depth + 1);
        return isRecord(obj) ? (obj[expr.property] ?? null) : null;
      }
      case "index": {
        const obj = evalExpr(expr.object, depth + 1);
        const idx = evalExpr(expr.index, depth + 1);
        if (Array.isArray(obj) && typeof idx === "number") {
          return obj[Math.trunc(idx)] ?? null;
        }
        if (isRecord(obj) && typeof idx === "string") {
          return obj[idx] ?? null;
        }
        return null;
      }
      case "fn": {
        if (ACTION_FUNCTIONS.has(expr.name)) {
          const actionArgs = expr.args.map((arg, idx) => {
            if (
              idx === 0 &&
              (expr.name === "@Set" ||
                expr.name === "@Toggle" ||
                expr.name === "@Reset") &&
              arg.kind === "state"
            ) {
              return arg.name;
            }
            return evalExpr(arg, depth + 1);
          });
          return {
            kind: "action",
            name: expr.name,
            args: actionArgs,
          } satisfies OpenUiAction;
        }
        return evalBuiltinFn(
          expr.name,
          expr.args.map((arg) => evalExpr(arg, depth + 1)),
        );
      }
      case "call": {
        if (expr.name === "Action") {
          const first = expr.args[0] ? evalExpr(expr.args[0], depth + 1) : [];
          return Array.isArray(first) ? first : [first];
        }
        const spec = componentMap.get(expr.name);
        if (!spec) {
          if (!streaming) {
            diagnostics.push({
              line: expr.line,
              code: "unknown-component",
              message: `Unknown component "${expr.name}".`,
            });
          }
          return null;
        }
        if (elementCount >= MAX_OPENUI_ELEMENTS) {
          if (!limitReported) {
            limitReported = true;
            diagnostics.push({
              line: expr.line,
              code: "limit",
              message: `Element count exceeded ${String(MAX_OPENUI_ELEMENTS)}.`,
            });
          }
          return null;
        }
        elementCount += 1;
        const props: Record<string, unknown> = {};
        const rawArgs = expr.args.map((arg) => evalExpr(arg, depth + 1));
        for (let i = 0; i < spec.props.length; i += 1) {
          const propSpec = spec.props[i];
          if (!propSpec) {
            continue;
          }
          const argVal = i < rawArgs.length ? rawArgs[i] : undefined;
          if (argVal !== undefined && argVal !== null) {
            props[propSpec.name] = argVal;
          } else if (propSpec.defaultValue !== undefined) {
            props[propSpec.name] = propSpec.defaultValue;
          } else if (propSpec.required && !streaming && !expr.partial) {
            diagnostics.push({
              line: expr.line,
              code: "missing-prop",
              message: `Component "${spec.name}" is missing required argument "${propSpec.name}".`,
            });
          }
        }
        return {
          kind: "element",
          type: spec.name,
          props,
          line: expr.line,
          ...(expr.partial ? { partial: true } : {}),
        } satisfies OpenUiElement;
      }
    }
  };

  for (const [name, stmt] of stateDecls) {
    state[name] = evalExpr(stmt.expr, 0);
  }
  if (options?.stateOverrides) {
    for (const [name, value] of Object.entries(options.stateOverrides)) {
      state[name] = value;
    }
  }

  let entryStmt: OpenUiStatement | undefined = bindings.get("root");
  if (!entryStmt) {
    for (const stmt of program.statements) {
      if (
        !stmt.isState &&
        stmt.expr.kind === "call" &&
        stmt.expr.name === library.root
      ) {
        entryStmt = stmt;
        break;
      }
    }
  }
  if (!entryStmt) {
    for (const stmt of program.statements) {
      if (!stmt.isState && stmt.expr.kind === "call") {
        entryStmt = stmt;
        break;
      }
    }
  }

  if (!entryStmt) {
    if (!streaming) {
      diagnostics.push({
        line: 1,
        code: "no-root",
        message: `Missing "root = ${library.root}(...)" entry statement.`,
      });
    }
    return {
      root: null,
      state,
      diagnostics,
      unresolvedRefs: [...unresolvedSet],
      elementCount: 0,
    };
  }

  visiting.add(entryStmt.target);
  const rootVal = evalExpr(entryStmt.expr, 0);
  visiting.delete(entryStmt.target);

  if (!isOpenUiElement(rootVal)) {
    if (!streaming) {
      diagnostics.push({
        line: entryStmt.line,
        code: "no-root",
        message: `Entry statement "${entryStmt.target}" did not evaluate to a component.`,
      });
    }
    return {
      root: null,
      state,
      diagnostics,
      unresolvedRefs: [...unresolvedSet],
      elementCount,
    };
  }

  return {
    root: rootVal,
    state,
    diagnostics,
    unresolvedRefs: [...unresolvedSet],
    elementCount,
  };
}

/* ------------------------------------------------ Yuki ADE Component Spec */

/**
 * Yuki ADE built-in OpenUI Lang component library.
 * Focused on code diff walkthroughs, modification explanations, structured comparisons,
 * interactive checklists, and host-integrated actions rendered natively in `nsh`.
 */
export const YUKI_OPENUI_LIBRARY: OpenUiLibrarySpec = {
  id: "yuki.ade",
  version: "1.0.0",
  root: "Walkthrough",
  components: [
    {
      name: "Walkthrough",
      description:
        "Top-level native container for code diff explanations, architecture guides, or interactive cards.",
      props: [
        { name: "title", type: "string", required: true },
        { name: "summary", type: "string" },
        { name: "children", type: "Element[]", required: true },
        { name: "badge", type: "string" },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "neutral",
        },
      ],
    },
    {
      name: "Stack",
      description:
        "Layout container arranging child components vertically (col) or horizontally (row).",
      props: [
        { name: "children", type: "Element[]", required: true },
        { name: "direction", type: '"col" | "row"', defaultValue: "col" },
      ],
    },
    {
      name: "Section",
      description:
        "Collapsible logical change group or titled step with optional subtitle.",
      props: [
        { name: "title", type: "string", required: true },
        { name: "children", type: "Element[]", required: true },
        { name: "description", type: "string" },
        { name: "collapsed", type: "boolean", defaultValue: false },
        { name: "badge", type: "string" },
      ],
    },
    {
      name: "Tabs",
      description:
        "Tabbed view switcher (e.g. By Layer / By File, Before / After).",
      props: [
        { name: "items", type: "Tab[]", required: true },
        { name: "defaultTab", type: "string" },
      ],
    },
    {
      name: "Tab",
      description: "One tab pane inside Tabs.",
      props: [
        { name: "id", type: "string", required: true },
        { name: "label", type: "string", required: true },
        { name: "children", type: "Element[]", required: true },
      ],
    },
    {
      name: "Card",
      description:
        "Grouped surface card for explanations, options, or metrics.",
      props: [
        { name: "children", type: "Element[]", required: true },
        { name: "title", type: "string" },
        { name: "subtitle", type: "string" },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "neutral",
        },
      ],
    },
    {
      name: "DiffHunk",
      description:
        "Inline native code diff block with syntax-aligned +/- lines, word-level highlights, jump-to-file, and anchored line/block Annotation explanations.",
      props: [
        { name: "file", type: "string", required: true },
        { name: "patch", type: "string", required: true },
        { name: "annotations", type: "Annotation[]" },
        { name: "startLine", type: "number", defaultValue: 1 },
        { name: "summary", type: "string" },
      ],
    },
    {
      name: "DiffRef",
      description:
        "Live workspace diff reference: Host resolves the exact real git diff hunk for `file` from the current task/workspace (zero hallucination, minimal tokens) and renders your Annotations inline.",
      props: [
        { name: "file", type: "string", required: true },
        { name: "annotations", type: "Annotation[]" },
        { name: "hunkIndex", type: "number" },
        { name: "summary", type: "string" },
        { name: "fromLine", type: "number" },
        { name: "toLine", type: "number" },
      ],
    },
    {
      name: "Annotation",
      description:
        "Modification explanation anchored to a specific line number inside DiffHunk/DiffRef (use line=0 for hunk-level note).",
      props: [
        { name: "line", type: "number", required: true },
        { name: "label", type: "string", required: true },
        { name: "body", type: "string", required: true },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "info",
        },
      ],
    },
    {
      name: "CodeBlock",
      description:
        "Monospace code snippet with copy button and optional jump-to-file link.",
      props: [
        { name: "code", type: "string", required: true },
        { name: "language", type: "string" },
        { name: "title", type: "string" },
        { name: "file", type: "string" },
        { name: "startLine", type: "number" },
      ],
    },
    {
      name: "Text",
      description: "Plain prose paragraph or caption.",
      props: [
        { name: "content", type: "string", required: true },
        {
          name: "tone",
          type: '"default" | "muted" | "info" | "success" | "warning" | "danger"',
          defaultValue: "default",
        },
        {
          name: "size",
          type: '"body" | "small" | "caption"',
          defaultValue: "body",
        },
      ],
    },
    {
      name: "Callout",
      description: "Highlighted note, impact summary, or risk warning banner.",
      props: [
        { name: "title", type: "string", required: true },
        { name: "body", type: "string" },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "info",
        },
      ],
    },
    {
      name: "Badge",
      description: "Compact status or risk label pill.",
      props: [
        { name: "label", type: "string", required: true },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "neutral",
        },
      ],
    },
    {
      name: "Metric",
      description:
        "Compact numeric stat card (e.g. files changed, +lines/-lines, latency).",
      props: [
        { name: "label", type: "string", required: true },
        { name: "value", type: "string | number", required: true },
        { name: "delta", type: "string" },
        {
          name: "tone",
          type: '"neutral" | "info" | "success" | "warning" | "danger"',
          defaultValue: "neutral",
        },
      ],
    },
    {
      name: "Table",
      description:
        "Compact comparison table with column headers and string/number cells.",
      props: [
        { name: "columns", type: "string[]", required: true },
        { name: "rows", type: "(string | number)[][]", required: true },
        { name: "caption", type: "string" },
      ],
    },
    {
      name: "Checklist",
      description:
        "Interactive checkable task/review items; optionally sends checked items back via action.",
      props: [
        { name: "items", type: "string[]", required: true },
        { name: "title", type: "string" },
        { name: "submitLabel", type: "string" },
      ],
    },
    {
      name: "ActionBar",
      description: "Horizontal row of interactive native Buttons.",
      props: [{ name: "actions", type: "Button[]", required: true }],
    },
    {
      name: "Button",
      description:
        "Clickable native button firing @OpenDiff(file, line?), @OpenFile(file, line?), @ToAssistant(text), @Copy(text), @Set($var, val), @Toggle($var), or @Reset($var).",
      props: [
        { name: "label", type: "string", required: true },
        { name: "action", type: "Action | Action[]", required: true },
        {
          name: "tone",
          type: '"default" | "primary" | "ghost" | "danger"',
          defaultValue: "default",
        },
      ],
    },
  ],
};

function formatComponentSignature(spec: OpenUiComponentSpec): string {
  const params = spec.props
    .map((p) => `${p.name}${p.required ? "" : "?"}: ${p.type}`)
    .join(", ");
  return `${spec.name}(${params})`;
}

/**
 * Generate concise, zero-drift OpenUI Lang prompt instructions directly
 * from `library` (avoids hand-maintained doc drift).
 */
export function generateOpenUiPrompt(
  library: OpenUiLibrarySpec = YUKI_OPENUI_LIBRARY,
): string {
  const signatures = library.components
    .map((c) => `- \`${formatComponentSignature(c)}\` — ${c.description}`)
    .join("\n");

  return [
    `# Yuki Native OpenUI Lang (${library.id} v${library.version})`,
    "",
    "Write one statement per line (`name = Component(arg1, arg2, ...)`). Positional arguments follow the signatures below; pass `null` to skip an optional middle argument. Forward references are hoisted: write `root = ...` on line 1 so the outline streams immediately.",
    "",
    "## State & Actions",
    "- Declare local reactive state with `$flag = false` and toggle/update it via `@Toggle($flag)`, `@Set($flag, value)`, or `@Reset($flag)`—no extra model turn needed.",
    "- Host actions for `Button`: `@OpenDiff(file, line?)`, `@OpenFile(file, line?)`, `@ToAssistant(promptText)`, `@Copy(text)`, `@OpenUrl(httpsUrl)`.",
    "- Built-in expressions & helpers: ternary `a ? b : c`, `== != < > && || + -`, `@Count`, `@Sum`, `@Avg`, `@Min`, `@Max`, `@Filter`, `@Sort`, `@Join`, `@Default`.",
    "",
    "## Components",
    signatures,
  ].join("\n");
}

import type { Dialecto } from "@/components/own-editor/highlight";
import { resolveTableInSchema } from "@/lib/sql-scope";
import type { SchemaNode } from "@/lib/types";

export interface SqlInlayHint {
  offset: number;
  label: string;
}

export interface InsertHintsOptions {
  dialecto?: Dialecto;
  schema?: SchemaNode[] | null;
  defaultSchema?: string;
}

type TokenKind = "word" | "ident" | "str" | "punct" | "other";

interface Token {
  kind: TokenKind;
  start: number;
  end: number;
  upper?: string;
  value?: string;
}

const INSERT_OR_REPLACE_RE = /\b(?:INSERT|REPLACE)\b/i;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const WORD_START_RE = /[A-Za-z_]/;
const DOLLAR_TAG_RE = /^\$[A-Za-z_0-9]*\$/;

const INSERT_MODIFIERS = new Set([
  "LOW_PRIORITY",
  "DELAYED",
  "HIGH_PRIORITY",
  "IGNORE",
  "OVERWRITE",
]);

const INSERT_OR_ACTIONS = new Set([
  "ABORT",
  "FAIL",
  "IGNORE",
  "REPLACE",
  "ROLLBACK",
]);

const REPLACE_MODIFIERS = new Set(["LOW_PRIORITY", "DELAYED"]);

const OUTPUT_STOP_KEYWORDS = new Set([
  "VALUES",
  "VALUE",
  "SELECT",
  "DEFAULT",
]);

function isWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v" ||
    /\s/.test(ch)
  );
}

function isPunctChar(ch: string): boolean {
  return (
    ch === "(" ||
    ch === ")" ||
    ch === "[" ||
    ch === "]" ||
    ch === "," ||
    ch === ";" ||
    ch === "."
  );
}

function isPunct(tok: Token | undefined, ch: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.value === ch;
}

function isWord(tok: Token | undefined, upper?: string): boolean {
  if (!tok || tok.kind !== "word") return false;
  return upper === undefined || tok.upper === upper;
}

function matchDollarTag(text: string, pos: number): string | null {
  if (text[pos] !== "$") return null;
  const m = DOLLAR_TAG_RE.exec(text.slice(pos));
  return m ? m[0] : null;
}

function tokenizeSql(text: string, dialecto: Dialecto): Token[] {
  const tokens: Token[] = [];
  const len = text.length;
  const mysqlEscapes = dialecto === "mysql";
  let i = 0;

  while (i < len) {
    const ch = text[i];

    // Whitespace
    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Line comments: -- ... \n (and # ... \n in MySQL)
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (mysqlEscapes && ch === "#") {
      const nl = text.indexOf("\n", i + 1);
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    // Block comments: /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }

    // Postgres E-strings: E'...' / e'...'
    if (
      (ch === "E" || ch === "e") &&
      text[i + 1] === "'" &&
      (i === 0 || !IDENT_CHAR_RE.test(text[i - 1]))
    ) {
      const start = i;
      i += 2;
      while (i < len) {
        const c = text[i];
        if (c === "\\") {
          i += i + 1 < len ? 2 : 1;
          continue;
        }
        if (c === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "str", start, end: i });
      continue;
    }

    // Single-quoted strings: '...'
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len) {
        const c = text[i];
        if (mysqlEscapes && c === "\\") {
          i += i + 1 < len ? 2 : 1;
          continue;
        }
        if (c === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "str", start, end: i });
      continue;
    }

    // Postgres dollar-quoted strings: $tag$...$tag$
    if (ch === "$") {
      const tag = matchDollarTag(text, i);
      if (tag) {
        const start = i;
        const close = text.indexOf(tag, i + tag.length);
        i = close === -1 ? len : close + tag.length;
        tokens.push({ kind: "str", start, end: i });
        continue;
      }
    }

    // Quoted identifiers: "..." or `...`
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      let value = "";
      while (i < len) {
        const c = text[i];
        if (c === quote) {
          if (text[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += c;
        i++;
      }
      tokens.push({ kind: "ident", start, end: i, value });
      continue;
    }

    // Single-character punctuation (including [ and ] so ARRAY['a]b', 2] parses cleanly)
    if (isPunctChar(ch)) {
      tokens.push({ kind: "punct", start: i, end: i + 1, value: ch });
      i++;
      continue;
    }

    // Words / bare identifiers
    if (WORD_START_RE.test(ch)) {
      const start = i;
      i++;
      while (i < len && IDENT_CHAR_RE.test(text[i])) i++;
      const raw = text.slice(start, i);
      tokens.push({
        kind: "word",
        start,
        end: i,
        value: raw,
        upper: raw.toUpperCase(),
      });
      continue;
    }

    // Other contiguous non-delimiter chars
    const start = i;
    i++;
    while (i < len) {
      const c = text[i];
      if (
        isWhitespace(c) ||
        c === "'" ||
        c === '"' ||
        c === "`" ||
        isPunctChar(c) ||
        (c === "-" && text[i + 1] === "-") ||
        (c === "/" && text[i + 1] === "*") ||
        (mysqlEscapes && c === "#") ||
        (c === "$" && matchDollarTag(text, i) !== null)
      ) {
        break;
      }
      i++;
    }
    tokens.push({ kind: "other", start, end: i });
  }

  return tokens;
}

function readIdentifier(
  tokens: readonly Token[],
  idx: number,
  text: string
): { name: string; nextIdx: number } | null {
  const tok = tokens[idx];
  if (!tok) return null;

  if (tok.kind === "word" || tok.kind === "ident") {
    return { name: tok.value ?? "", nextIdx: idx + 1 };
  }

  // Handle SQL Server bracket identifiers [col name] when parsing table/column names
  if (isPunct(tok, "[")) {
    let pos = tok.start + 1;
    let name = "";
    let closed = false;
    while (pos < text.length) {
      const c = text[pos];
      if (c === "]") {
        if (text[pos + 1] === "]") {
          name += "]";
          pos += 2;
          continue;
        }
        pos++;
        closed = true;
        break;
      }
      name += c;
      pos++;
    }
    if (!closed) return null;
    let nextIdx = idx + 1;
    while (nextIdx < tokens.length && tokens[nextIdx].start < pos) {
      nextIdx++;
    }
    return { name, nextIdx };
  }

  return null;
}

function readTableRef(
  tokens: readonly Token[],
  idx: number,
  text: string
): { schema?: string; table: string; nextIdx: number } | null {
  const first = readIdentifier(tokens, idx, text);
  if (!first) return null;

  const parts = [first.name];
  let cur = first.nextIdx;

  for (let i = 0; i < 2; i++) {
    if (!isPunct(tokens[cur], ".")) break;
    const nextPart = readIdentifier(tokens, cur + 1, text);
    if (!nextPart) return null;
    parts.push(nextPart.name);
    cur = nextPart.nextIdx;
  }

  if (parts.length === 1) {
    return { table: parts[0], nextIdx: cur };
  }
  if (parts.length === 2) {
    return { schema: parts[0], table: parts[1], nextIdx: cur };
  }
  return { schema: parts[1], table: parts[2], nextIdx: cur };
}

function skipBalancedParens(tokens: readonly Token[], openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < tokens.length && depth > 0) {
    const t = tokens[i];
    if (isPunct(t, "(")) depth++;
    else if (isPunct(t, ")")) depth--;
    i++;
  }
  return i;
}

export function extractInsertInlayHints(
  text: string,
  options?: InsertHintsOptions
): SqlInlayHint[] {
  if (!INSERT_OR_REPLACE_RE.test(text)) return [];

  const dialecto = options?.dialecto ?? "standard";
  const tokens = tokenizeSql(text, dialecto);
  const hints: SqlInlayHint[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!isWord(tok)) {
      i++;
      continue;
    }

    const isInsert = tok.upper === "INSERT";
    const isReplace = tok.upper === "REPLACE";
    if (!isInsert && !isReplace) {
      i++;
      continue;
    }

    const startIdx = i;
    let cur = i + 1;

    if (isReplace) {
      // Ignore function call REPLACE(...)
      if (isPunct(tokens[cur], "(")) {
        i = startIdx + 1;
        continue;
      }
      while (isWord(tokens[cur]) && REPLACE_MODIFIERS.has(tokens[cur].upper!)) {
        cur++;
      }
      if (!isWord(tokens[cur], "INTO")) {
        i = startIdx + 1;
        continue;
      }
      cur++;
    } else {
      // Skip optional INSERT modifiers
      while (cur < tokens.length) {
        const t = tokens[cur];
        if (isWord(t) && INSERT_MODIFIERS.has(t.upper!)) {
          cur++;
          continue;
        }
        if (
          isWord(t, "OR") &&
          isWord(tokens[cur + 1]) &&
          INSERT_OR_ACTIONS.has(tokens[cur + 1].upper!)
        ) {
          cur += 2;
          continue;
        }
        if (isWord(t, "TOP") && isPunct(tokens[cur + 1], "(")) {
          cur = skipBalancedParens(tokens, cur + 1);
          continue;
        }
        break;
      }
      if (isWord(tokens[cur], "INTO")) {
        cur++;
      }
    }

    // Parse target table name (1-3 dot-separated identifiers)
    const tableRef = readTableRef(tokens, cur, text);
    if (!tableRef) {
      i = startIdx + 1;
      continue;
    }
    cur = tableRef.nextIdx;

    // Skip optional Postgres alias: AS <ident>
    if (isWord(tokens[cur], "AS")) {
      const alias = readIdentifier(tokens, cur + 1, text);
      if (alias) cur = alias.nextIdx;
    }

    // Optional explicit column list: (col1, col2, ...)
    let hasExplicitColumns = false;
    let columns: string[] = [];
    if (isPunct(tokens[cur], "(")) {
      hasExplicitColumns = true;
      cur++;
      let validList = true;
      while (cur < tokens.length) {
        const ct = tokens[cur];
        if (isPunct(ct, ")")) {
          cur++;
          break;
        }
        if (isPunct(ct, ",")) {
          columns.push("");
          cur++;
          continue;
        }
        if (isPunct(ct, ";")) {
          validList = false;
          break;
        }
        const ident = readIdentifier(tokens, cur, text);
        if (!ident) {
          validList = false;
          break;
        }
        columns.push(ident.name);
        cur = ident.nextIdx;
        if (isPunct(tokens[cur], ",")) {
          cur++;
        } else if (isPunct(tokens[cur], ")")) {
          cur++;
          break;
        } else {
          validList = false;
          break;
        }
      }
      if (!validList) {
        i = startIdx + 1;
        continue;
      }
    }

    // Skip optional clauses between column list and VALUES
    while (cur < tokens.length) {
      if (
        isWord(tokens[cur], "OVERRIDING") &&
        (isWord(tokens[cur + 1], "SYSTEM") || isWord(tokens[cur + 1], "USER")) &&
        isWord(tokens[cur + 2], "VALUE")
      ) {
        cur += 3;
        continue;
      }
      if (isWord(tokens[cur], "OUTPUT")) {
        cur++;
        let depth = 0;
        while (cur < tokens.length) {
          const ot = tokens[cur];
          if (depth === 0) {
            if (isPunct(ot, ";")) break;
            if (isWord(ot) && OUTPUT_STOP_KEYWORDS.has(ot.upper!)) break;
          }
          if (isPunct(ot, "(") || isPunct(ot, "[")) depth++;
          else if (isPunct(ot, ")") || isPunct(ot, "]")) {
            depth = Math.max(0, depth - 1);
          }
          cur++;
        }
        continue;
      }
      break;
    }

    // Require VALUES or VALUE
    if (!isWord(tokens[cur], "VALUES") && !isWord(tokens[cur], "VALUE")) {
      i = startIdx + 1;
      continue;
    }
    cur++;

    // Fallback to schema columns if no explicit column list was provided
    if (!hasExplicitColumns && options?.schema && options.schema.length > 0) {
      const resolved = resolveTableInSchema(
        options.schema,
        tableRef.table,
        tableRef.schema,
        options.defaultSchema
      );
      if (resolved) {
        columns = resolved.table.columns.map((c) => c.name);
      }
    }

    if (columns.length === 0) {
      i = startIdx + 1;
      continue;
    }

    // Parse one or more value tuples
    while (cur < tokens.length && isPunct(tokens[cur], "(")) {
      cur++;
      let depth = 0;
      let colIndex = 0;
      let exprStartOffset: number | null = null;
      let closedByParen = false;

      while (cur < tokens.length) {
        const vt = tokens[cur];
        if (depth === 0 && isPunct(vt, ",")) {
          if (
            exprStartOffset !== null &&
            colIndex < columns.length &&
            columns[colIndex]
          ) {
            hints.push({ offset: exprStartOffset, label: columns[colIndex] });
          }
          colIndex++;
          exprStartOffset = null;
          cur++;
          continue;
        }
        if (depth === 0 && (isPunct(vt, ")") || isPunct(vt, ";"))) {
          if (
            exprStartOffset !== null &&
            colIndex < columns.length &&
            columns[colIndex]
          ) {
            hints.push({ offset: exprStartOffset, label: columns[colIndex] });
          }
          if (isPunct(vt, ")")) {
            closedByParen = true;
            cur++;
          }
          break;
        }

        if (exprStartOffset === null) {
          exprStartOffset = vt.start;
        }
        if (isPunct(vt, "(") || isPunct(vt, "[")) {
          depth++;
        } else if (isPunct(vt, ")") || isPunct(vt, "]")) {
          depth = Math.max(0, depth - 1);
        }
        cur++;
      }

      // Flush unclosed tuple at EOF (supports typing in progress)
      if (!closedByParen && cur >= tokens.length) {
        if (
          exprStartOffset !== null &&
          colIndex < columns.length &&
          columns[colIndex]
        ) {
          hints.push({ offset: exprStartOffset, label: columns[colIndex] });
        }
        break;
      }

      if (!closedByParen) break;

      if (isPunct(tokens[cur], ",") && isPunct(tokens[cur + 1], "(")) {
        cur++;
      } else {
        break;
      }
    }

    i = Math.max(startIdx + 1, cur);
  }

  return hints;
}

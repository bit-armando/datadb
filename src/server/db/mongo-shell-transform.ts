import vm from "node:vm";

const UNAMBIGUOUS_ASYNC_METHODS = new Set([
  "showDbs",
  "showCollections",
  "getCollectionNames",
  "getCollectionInfos",
  "runCommand",
  "adminCommand",
  "stats",
  "createCollection",
  "dropDatabase",
  "listCommands",
  "findOne",
  "countDocuments",
  "estimatedDocumentCount",
  "distinct",
  "insertOne",
  "insertMany",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndUpdate",
  "findOneAndDelete",
  "findOneAndReplace",
  "bulkWrite",
  "getIndexes",
  "createIndex",
  "createIndexes",
  "dropIndex",
  "dropIndexes",
  "drop",
  "renameCollection",
  "toArray",
  "itcount",
  "hasNext",
  "explain",
]);

const DB_ROOTED_ASYNC_METHODS = new Set(["forEach", "map", "count", "size", "next"]);

const NO_RETURN_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "if",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "throw",
  "return",
  "break",
  "continue",
  "debugger",
]);

const EXPR_KEYWORDS_BEFORE_REGEX = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "await",
  "yield",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
  "of",
]);

const CONTROL_PARENS_BEFORE_BRACE = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
]);

const EXPR_PREFIX_KEYWORDS = new Set([
  "return",
  "await",
  "typeof",
  "void",
  "delete",
  "throw",
  "new",
  "else",
  "yield",
  "case",
  "in",
  "instanceof",
  "of",
]);

type TokenKind =
  | "ident"
  | "num"
  | "str"
  | "tpl_full"
  | "tpl_head"
  | "tpl_mid"
  | "tpl_tail"
  | "regex"
  | "punct"
  | "comment"
  | "ws";

interface Tok {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
}

const isIdentStart = (c: string) => /[A-Za-z_$]/.test(c);
const isIdentPart = (c: string) => /[A-Za-z0-9_$]/.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";

/** Tokenizes JS source accurately enough for scope, chain, and statement splitting. */
function tokenizeJs(src: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  let canRegex = true;

  // Stack of brace depths where each open `${` inside a template literal lives.
  const templateExprBraceDepths: number[] = [];
  let braceDepth = 0;

  const scanTemplateChunk = (start: number, isHead: boolean): void => {
    let j = isHead ? start + 1 : start + 1;
    while (j < src.length) {
      const ch = src[j];
      if (ch === "\\" && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (ch === "`") {
        tokens.push({
          kind: isHead ? "tpl_full" : "tpl_tail",
          value: src.slice(start, j + 1),
          start,
          end: j + 1,
        });
        i = j + 1;
        canRegex = false;
        return;
      }
      if (ch === "$" && src[j + 1] === "{") {
        tokens.push({
          kind: isHead ? "tpl_head" : "tpl_mid",
          value: src.slice(start, j + 2),
          start,
          end: j + 2,
        });
        braceDepth++;
        templateExprBraceDepths.push(braceDepth);
        i = j + 2;
        canRegex = true;
        return;
      }
      j++;
    }
    tokens.push({
      kind: isHead ? "tpl_full" : "tpl_tail",
      value: src.slice(start),
      start,
      end: src.length,
    });
    i = src.length;
    canRegex = false;
  };

  while (i < src.length) {
    const c = src[i];

    // Whitespace
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      const start = i;
      while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\r" || src[i] === "\n")) {
        i++;
      }
      tokens.push({ kind: "ws", value: src.slice(start, i), start, end: i });
      continue;
    }

    // Line comment
    if (c === "/" && src[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      tokens.push({ kind: "comment", value: src.slice(start, i), start, end: i });
      continue;
    }

    // Block comment
    if (c === "/" && src[i + 1] === "*") {
      const start = i;
      const close = src.indexOf("*/", i + 2);
      i = close === -1 ? src.length : close + 2;
      tokens.push({ kind: "comment", value: src.slice(start, i), start, end: i });
      continue;
    }

    // Regex literal vs '/'
    if (c === "/" && canRegex) {
      const start = i;
      i++;
      let inClass = false;
      while (i < src.length) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]" && inClass) inClass = false;
        else if (ch === "/" && !inClass) {
          i++;
          while (i < src.length && /[a-z]/i.test(src[i])) i++;
          break;
        } else if (ch === "\n") {
          break;
        }
        i++;
      }
      tokens.push({ kind: "regex", value: src.slice(start, i), start, end: i });
      canRegex = false;
      continue;
    }

    // String literal
    if (c === '"' || c === "'") {
      const start = i;
      const quote = c;
      i++;
      while (i < src.length) {
        if (src[i] === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "str", value: src.slice(start, i), start, end: i });
      canRegex = false;
      continue;
    }

    // Template literal start
    if (c === "`") {
      scanTemplateChunk(i, true);
      continue;
    }

    // Closing brace that may resume a template literal
    if (c === "}") {
      const topTplDepth = templateExprBraceDepths[templateExprBraceDepths.length - 1];
      if (topTplDepth !== undefined && braceDepth === topTplDepth) {
        templateExprBraceDepths.pop();
        braceDepth--;
        scanTemplateChunk(i, false);
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ kind: "punct", value: "}", start: i, end: i + 1 });
      i++;
      canRegex = true;
      continue;
    }

    if (c === "{") {
      braceDepth++;
      tokens.push({ kind: "punct", value: "{", start: i, end: i + 1 });
      i++;
      canRegex = true;
      continue;
    }

    // Numbers
    if (isDigit(c) || (c === "." && i + 1 < src.length && isDigit(src[i + 1]))) {
      const start = i;
      if (c === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        i += 2;
        while (i < src.length && /[0-9a-fA-F_]/.test(src[i])) i++;
      } else {
        while (i < src.length && (isDigit(src[i]) || src[i] === "_")) i++;
        if (src[i] === "." && i + 1 < src.length && isDigit(src[i + 1])) {
          i++;
          while (i < src.length && (isDigit(src[i]) || src[i] === "_")) i++;
        }
        if ((src[i] === "e" || src[i] === "E") && i + 1 < src.length) {
          i++;
          if (src[i] === "+" || src[i] === "-") i++;
          while (i < src.length && isDigit(src[i])) i++;
        }
      }
      if (src[i] === "n") i++;
      tokens.push({ kind: "num", value: src.slice(start, i), start, end: i });
      canRegex = false;
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      const word = src.slice(start, i);
      tokens.push({ kind: "ident", value: word, start, end: i });
      canRegex = EXPR_KEYWORDS_BEFORE_REGEX.has(word);
      continue;
    }

    // Multi-char punctuators relevant to JS syntax
    const two = src.slice(i, i + 2);
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === ">>>" || three === "**=" || three === "??=" || three === "&&=" || three === "||=" || three === "...") {
      tokens.push({ kind: "punct", value: three, start: i, end: i + 3 });
      i += 3;
      canRegex = true;
      continue;
    }
    if (
      two === "=>" ||
      two === "?." ||
      two === "??" ||
      two === "&&" ||
      two === "||" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "<<" ||
      two === ">>" ||
      two === "**" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "%="
    ) {
      tokens.push({ kind: "punct", value: two, start: i, end: i + 2 });
      i += 2;
      canRegex = true;
      continue;
    }
    if (two === "++" || two === "--") {
      tokens.push({ kind: "punct", value: two, start: i, end: i + 2 });
      i += 2;
      canRegex = false;
      continue;
    }

    tokens.push({ kind: "punct", value: c, start: i, end: i + 1 });
    i++;
    canRegex = c !== ")" && c !== "]";
  }

  return tokens;
}

/** Pass 1: translates line-level `show dbs`, `show collections`, `use <db>` at top-level depth 0. */
function aplicarComandosShell(raw: string): string {
  const lines = raw.split("\n");
  const out: string[] = [];

  let depth = 0;
  let inBlockComment = false;
  let inString: '"' | "'" | null = null;
  const tplBraceDepths: number[] = [];
  let inTemplate = false;

  const updateLineState = (line: string): void => {
    let i = 0;
    let canRegex = true;
    while (i < line.length) {
      if (inBlockComment) {
        const close = line.indexOf("*/", i);
        if (close === -1) return;
        inBlockComment = false;
        i = close + 2;
        continue;
      }
      if (inString) {
        if (line[i] === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (line[i] === inString) {
          inString = null;
          canRegex = false;
        }
        i++;
        continue;
      }
      if (inTemplate) {
        if (line[i] === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (line[i] === "`") {
          inTemplate = false;
          canRegex = false;
          i++;
          continue;
        }
        if (line[i] === "$" && line[i + 1] === "{") {
          inTemplate = false;
          depth++;
          tplBraceDepths.push(depth);
          i += 2;
          canRegex = true;
          continue;
        }
        i++;
        continue;
      }

      const c = line[i];
      if (c === " " || c === "\t" || c === "\r") {
        i++;
        continue;
      }
      if (c === "/" && line[i + 1] === "/") {
        return;
      }
      if (c === "/" && line[i + 1] === "*") {
        const close = line.indexOf("*/", i + 2);
        if (close === -1) {
          inBlockComment = true;
          return;
        }
        i = close + 2;
        continue;
      }
      if (c === "/" && canRegex) {
        i++;
        let inClass = false;
        while (i < line.length) {
          if (line[i] === "\\" && i + 1 < line.length) {
            i += 2;
            continue;
          }
          if (line[i] === "[") inClass = true;
          else if (line[i] === "]" && inClass) inClass = false;
          else if (line[i] === "/" && !inClass) {
            i++;
            break;
          }
          i++;
        }
        canRegex = false;
        continue;
      }
      if (c === '"' || c === "'") {
        inString = c;
        i++;
        continue;
      }
      if (c === "`") {
        inTemplate = true;
        i++;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        depth++;
        canRegex = true;
        i++;
        continue;
      }
      if (c === "}") {
        const topTpl = tplBraceDepths[tplBraceDepths.length - 1];
        if (topTpl !== undefined && depth === topTpl) {
          tplBraceDepths.pop();
          depth--;
          inTemplate = true;
          i++;
          continue;
        }
        depth = Math.max(0, depth - 1);
        canRegex = true;
        i++;
        continue;
      }
      if (c === ")" || c === "]") {
        depth = Math.max(0, depth - 1);
        canRegex = false;
        i++;
        continue;
      }
      if (isIdentStart(c)) {
        const start = i;
        i++;
        while (i < line.length && isIdentPart(line[i])) i++;
        canRegex = EXPR_KEYWORDS_BEFORE_REGEX.has(line.slice(start, i));
        continue;
      }
      canRegex = true;
      i++;
    }
    // Single-line strings without trailing backslash terminate at EOL
    if (inString && !line.endsWith("\\")) {
      inString = null;
    }
  };

  for (const line of lines) {
    const atTopLevel = depth === 0 && !inBlockComment && !inString && !inTemplate;
    if (atTopLevel) {
      const m = /^(\s*)(.*?)(?:\s*;)?(\s*(?:\/\/.*)?)$/.exec(line);
      if (m) {
        const indent = m[1];
        const body = m[2].trim();
        const trailing = m[3];

        if (/^show\s+(?:dbs|databases)$/i.test(body)) {
          out.push(`${indent}__shell.showDbs();${trailing}`);
          continue;
        }
        if (/^show\s+(?:collections|tables)$/i.test(body)) {
          out.push(`${indent}__shell.showCollections();${trailing}`);
          continue;
        }
        const useMatch = /^use\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$-]+))$/.exec(body);
        if (useMatch) {
          const dbName = useMatch[1] ?? useMatch[2] ?? useMatch[3];
          out.push(`${indent}db = __shell.use(${JSON.stringify(dbName)});${trailing}`);
          continue;
        }
      }
    }
    out.push(line);
    updateLineState(line);
  }

  return out.join("\n");
}

/** Pass 2: inserts `await ` for un-awaited async shell calls in async scopes only. */
function autoAwaitShell(src: string): string {
  const all = tokenizeJs(src);
  const sig = all.filter((t) => t.kind !== "ws" && t.kind !== "comment");
  if (sig.length === 0) return src;

  // Match open/close delimiters on `sig`
  const matchOpen = new Map<number, number>();
  const openStack: number[] = [];
  for (let i = 0; i < sig.length; i++) {
    const v = sig[i].value;
    if (v === "(" || v === "[" || v === "{" || sig[i].kind === "tpl_head") {
      openStack.push(i);
    } else if (sig[i].kind === "tpl_mid") {
      const openIdx = openStack.pop();
      if (openIdx !== undefined) matchOpen.set(i, openIdx);
      openStack.push(i);
    } else if (v === ")" || v === "]" || v === "}" || sig[i].kind === "tpl_tail") {
      const openIdx = openStack.pop();
      if (openIdx !== undefined) {
        matchOpen.set(i, openIdx);
      }
    }
  }

  const isArrowAsync = (arrowIdx: number): boolean => {
    const prev = sig[arrowIdx - 1];
    if (!prev) return false;
    if (prev.kind === "ident") {
      const before = sig[arrowIdx - 2];
      return before?.kind === "ident" && before.value === "async";
    }
    if (prev.value === ")") {
      const openIdx = matchOpen.get(arrowIdx - 1);
      if (openIdx === undefined) return false;
      const before = sig[openIdx - 1];
      return before?.kind === "ident" && before.value === "async";
    }
    return false;
  };

  const isBraceAsync = (braceIdx: number, enclosingAsync: boolean): boolean => {
    const prev = sig[braceIdx - 1];
    if (!prev) return enclosingAsync;
    if (prev.value === "=>") {
      return isArrowAsync(braceIdx - 1);
    }
    if (prev.value === ")") {
      const openIdx = matchOpen.get(braceIdx - 1);
      if (openIdx === undefined) return enclosingAsync;
      const beforeParen = openIdx - 1;
      const tokBefore = sig[beforeParen];
      if (!tokBefore) return enclosingAsync;
      // Control flow blocks inherit enclosing async scope
      if (tokBefore.kind === "ident" && CONTROL_PARENS_BEFORE_BRACE.has(tokBefore.value)) {
        return enclosingAsync;
      }
      // `function [name](...)` or `function* [name](...)`
      if (tokBefore.kind === "ident" && tokBefore.value === "function") {
        const maybeAsync = sig[beforeParen - 1];
        return maybeAsync?.kind === "ident" && maybeAsync.value === "async";
      }
      if (tokBefore.kind === "ident" || tokBefore.value === "*") {
        let cursor = beforeParen - 1;
        if (sig[cursor]?.value === "*") cursor--;
        if (sig[cursor]?.kind === "ident" && sig[cursor].value === "function") {
          const maybeAsync = sig[cursor - 1];
          return maybeAsync?.kind === "ident" && maybeAsync.value === "async";
        }
        // Object/class method shorthand: `foo() { ... }` or `async foo() { ... }`
        const prevMethod = sig[beforeParen - 1];
        if (prevMethod?.value === "*") {
          const maybeAsync = sig[beforeParen - 2];
          return maybeAsync?.kind === "ident" && maybeAsync.value === "async";
        }
        return prevMethod?.kind === "ident" && prevMethod.value === "async";
      }
      // `[sym]() { ... }`
      if (tokBefore.value === "]") {
        const brOpen = matchOpen.get(beforeParen);
        if (brOpen !== undefined) {
          const maybeAsync = sig[brOpen - 1];
          return maybeAsync?.kind === "ident" && maybeAsync.value === "async";
        }
      }
    }
    return enclosingAsync;
  };

  const traceChainStart = (dotIdx: number): { startIdx: number; rootName: string | null } | null => {
    let pos = dotIdx;
    while (pos > 0) {
      const prevIdx = pos - 1;
      const prev = sig[prevIdx];
      if (!prev) return null;

      if (prev.value === ")") {
        const openIdx = matchOpen.get(prevIdx);
        if (openIdx === undefined) return null;
        const calleeIdx = openIdx - 1;
        const callee = sig[calleeIdx];
        if (!callee) return { startIdx: openIdx, rootName: null };

        if (callee.value === ")" || callee.value === "]") {
          pos = openIdx;
          continue;
        }
        if (callee.kind === "ident" && !EXPR_PREFIX_KEYWORDS.has(callee.value)) {
          const beforeCallee = sig[calleeIdx - 1];
          if (beforeCallee && (beforeCallee.value === "." || beforeCallee.value === "?.")) {
            pos = calleeIdx - 1;
            continue;
          }
          return { startIdx: calleeIdx, rootName: callee.value };
        }
        return { startIdx: openIdx, rootName: null };
      }

      if (prev.value === "]") {
        const openIdx = matchOpen.get(prevIdx);
        if (openIdx === undefined) return null;
        const targetIdx = openIdx - 1;
        const target = sig[targetIdx];
        if (!target) return { startIdx: openIdx, rootName: null };

        if (target.value === ")" || target.value === "]") {
          pos = targetIdx + 1;
          continue;
        }
        if (target.kind === "ident" && !EXPR_PREFIX_KEYWORDS.has(target.value)) {
          const beforeTarget = sig[targetIdx - 1];
          if (beforeTarget && (beforeTarget.value === "." || beforeTarget.value === "?.")) {
            pos = targetIdx - 1;
            continue;
          }
          return { startIdx: targetIdx, rootName: target.value };
        }
        return { startIdx: openIdx, rootName: null };
      }

      if (prev.kind === "ident" && !EXPR_PREFIX_KEYWORDS.has(prev.value)) {
        const beforeIdent = sig[prevIdx - 1];
        if (beforeIdent && (beforeIdent.value === "." || beforeIdent.value === "?.")) {
          pos = prevIdx - 1;
          continue;
        }
        return { startIdx: prevIdx, rootName: prev.value };
      }

      return null;
    }
    return null;
  };

  const braceAsyncStack: boolean[] = [true];
  const conciseArrows: { isAsync: boolean; depth: number }[] = [];
  let delimDepth = 0;

  const currentAsync = (): boolean => {
    if (conciseArrows.length > 0) {
      return conciseArrows[conciseArrows.length - 1].isAsync;
    }
    return braceAsyncStack[braceAsyncStack.length - 1];
  };

  const insertOffsets = new Set<number>();

  for (let i = 0; i < sig.length; i++) {
    const tok = sig[i];

    // Pop concise arrows on `,` or `;` at the arrow's depth
    if ((tok.value === "," || tok.value === ";") && conciseArrows.length > 0) {
      while (conciseArrows.length > 0 && conciseArrows[conciseArrows.length - 1].depth === delimDepth) {
        conciseArrows.pop();
      }
    }

    if (tok.kind === "tpl_mid") {
      // `tpl_mid` closes one `${...}` interpolation and opens the next: net depth change is 0.
      if (braceAsyncStack.length > 1) braceAsyncStack.pop();
      braceAsyncStack.push(currentAsync());
      continue;
    }

    if (tok.value === "{" || tok.kind === "tpl_head") {
      const nextAsync = tok.value === "{" ? isBraceAsync(i, currentAsync()) : currentAsync();
      braceAsyncStack.push(nextAsync);
      delimDepth++;
      continue;
    }

    if (tok.value === "}" || tok.kind === "tpl_tail") {
      delimDepth = Math.max(0, delimDepth - 1);
      while (conciseArrows.length > 0 && delimDepth < conciseArrows[conciseArrows.length - 1].depth) {
        conciseArrows.pop();
      }
      if (braceAsyncStack.length > 1) braceAsyncStack.pop();
      continue;
    }

    if (tok.value === "(" || tok.value === "[") {
      delimDepth++;
      continue;
    }

    if (tok.value === ")" || tok.value === "]") {
      delimDepth = Math.max(0, delimDepth - 1);
      while (conciseArrows.length > 0 && delimDepth < conciseArrows[conciseArrows.length - 1].depth) {
        conciseArrows.pop();
      }
      continue;
    }

    if (tok.value === "=>" && sig[i + 1]?.value !== "{") {
      conciseArrows.push({ isAsync: isArrowAsync(i), depth: delimDepth });
      continue;
    }

    // Check `.methodName(`
    if (
      tok.kind === "ident" &&
      i > 0 &&
      (sig[i - 1].value === "." || sig[i - 1].value === "?.") &&
      sig[i + 1]?.value === "("
    ) {
      if (!currentAsync()) continue;

      const isUnambiguous = UNAMBIGUOUS_ASYNC_METHODS.has(tok.value);
      const isDbRooted = DB_ROOTED_ASYNC_METHODS.has(tok.value);
      if (!isUnambiguous && !isDbRooted) continue;

      const chain = traceChainStart(i - 1);
      if (!chain) continue;
      if (isDbRooted && chain.rootName !== "db" && chain.rootName !== "__shell") continue;

      const beforeChain = sig[chain.startIdx - 1];
      if (beforeChain?.kind === "ident" && beforeChain.value === "await") continue;

      insertOffsets.add(sig[chain.startIdx].start);
    }
  }

  if (insertOffsets.size === 0) return src;
  const sorted = [...insertOffsets].sort((a, b) => a - b);
  let out = "";
  let prev = 0;
  for (const offset of sorted) {
    out += src.slice(prev, offset) + "await ";
    prev = offset;
  }
  out += src.slice(prev);
  return out;
}

const LINE_START_CONTINUATIONS = new Set([
  ".",
  "?.",
  "?",
  ":",
  "&&",
  "||",
  "??",
  "+",
  "-",
  "*",
  "/",
  "%",
  "=>",
  "else",
  "catch",
  "finally",
  "instanceof",
  "in",
]);

const LINE_END_CONTINUATIONS = new Set([
  ".",
  "?.",
  "?",
  ":",
  ",",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "=>",
  "&&",
  "||",
  "??",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  ">",
  "<=",
  ">=",
  "const",
  "let",
  "var",
  "else",
  "do",
  "try",
  "finally",
  "throw",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "in",
  "instanceof",
  "of",
  "function",
  "async",
  "class",
]);

/** Splits JS source into top-level statements, handling `;` and ASI newline boundaries. */
export function dividirSentenciasTopLevel(code: string): string[] {
  const all = tokenizeJs(code);
  const sig = all.filter((t) => t.kind !== "ws" && t.kind !== "comment");
  if (sig.length === 0) return [];

  const statements: string[] = [];
  let depth = 0;
  let stmtStart = 0;
  let hasSigInStmt = false;

  for (let i = 0; i < sig.length; i++) {
    const tok = sig[i];
    const next = sig[i + 1];

    if (!hasSigInStmt) {
      stmtStart = tok.start;
    }

    if (tok.kind === "tpl_mid") {
      hasSigInStmt = true;
    } else if (tok.value === "(" || tok.value === "[" || tok.value === "{" || tok.kind === "tpl_head") {
      depth++;
      hasSigInStmt = true;
    } else if (tok.value === ")" || tok.value === "]" || tok.value === "}" || tok.kind === "tpl_tail") {
      depth = Math.max(0, depth - 1);
      hasSigInStmt = true;
    } else {
      hasSigInStmt = true;
    }

    if (depth > 0) continue;

    if (tok.value === ";") {
      const slice = code.slice(stmtStart, tok.end).trim();
      if (slice) statements.push(slice);
      stmtStart = tok.end;
      hasSigInStmt = false;
      continue;
    }

    if (!next) {
      const slice = code.slice(stmtStart).trim();
      if (slice) statements.push(slice);
      stmtStart = code.length;
      hasSigInStmt = false;
      continue;
    }

    // Check if there is a newline between `tok.end` and `next.start` (outside comments)
    const between = code.slice(tok.end, next.start);
    if (hasSigInStmt && between.includes("\n")) {
      // Closing brace of block statement usually ends a statement unless followed by else/catch/finally/while or chained
      const tokContinues = tok.value !== "}" && LINE_END_CONTINUATIONS.has(tok.value);
      const nextContinues = LINE_START_CONTINUATIONS.has(next.value);
      // Wait for `while (...)` after `do { ... }`
      const currentRaw = code.slice(stmtStart, tok.end).trimStart();
      const isDoWhile = /^do\b/.test(currentRaw) && next.value === "while";
      // Single-line control flow body without braces (e.g. `if (cond)\n  stmt`)
      const isControlHeader =
        tok.value === ")" &&
        /^(?:if|for|while|with|else\s+if)\b/.test(currentRaw) &&
        !currentRaw.includes("{");

      if (!tokContinues && !nextContinues && !isDoWhile && !isControlHeader) {
        const slice = code.slice(stmtStart, tok.end).trim();
        if (slice) statements.push(slice);
        stmtStart = tok.end;
        hasSigInStmt = false;
      }
    }
  }

  return statements;
}

function stripTrailingSemicolons(stmt: string): string {
  const all = tokenizeJs(stmt);
  for (let i = all.length - 1; i >= 0; i--) {
    const t = all[i];
    if (t.kind === "ws" || t.kind === "comment") continue;
    if (t.value === ";") {
      return (stmt.slice(0, t.start) + stmt.slice(t.end)).trim();
    }
    break;
  }
  return stmt.trim();
}

function startsWithNoReturnKeyword(stmt: string): boolean {
  const sig = tokenizeJs(stmt).filter((t) => t.kind !== "ws" && t.kind !== "comment");
  if (sig.length === 0) return true;
  const first = sig[0];
  if (first.kind !== "ident") return false;
  if (NO_RETURN_KEYWORDS.has(first.value)) return true;
  if (first.value === "async" && sig[1]?.kind === "ident" && sig[1].value === "function") {
    return true;
  }
  return false;
}

const EXCLUDED_DECLARATION_NAMES = new Set([
  "db",
  "__shell",
  "undefined",
  "NaN",
  "Infinity",
  "arguments",
  "eval",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "await",
  "async",
]);

function skipUntilTopLevelSeparator(
  sig: Tok[],
  startPos: number,
  stopChars: ReadonlySet<string>
): number {
  let pos = startPos;
  let depth = 0;
  while (pos < sig.length) {
    const val = sig[pos].value;
    const kind = sig[pos].kind;
    if (depth === 0 && stopChars.has(val)) {
      return pos;
    }
    if (val === "(" || val === "[" || val === "{" || kind === "tpl_head" || kind === "tpl_mid") {
      depth++;
    } else if (val === ")" || val === "]" || val === "}" || kind === "tpl_tail") {
      if (depth === 0) return pos;
      depth--;
    }
    pos++;
  }
  return pos;
}

function parseBindingPattern(sig: Tok[], startPos: number, out: string[]): number {
  const tok = sig[startPos];
  if (!tok) return startPos;

  if (tok.kind === "ident") {
    out.push(tok.value);
    return startPos + 1;
  }

  if (tok.value === "{") {
    let pos = startPos + 1;
    while (pos < sig.length && sig[pos].value !== "}") {
      const cur = sig[pos];
      if (cur.value === ",") {
        pos++;
        continue;
      }
      if (cur.value === "...") {
        pos = parseBindingPattern(sig, pos + 1, out);
        pos = skipUntilTopLevelSeparator(sig, pos, new Set([",", "}"]));
        continue;
      }
      if (cur.value === "[") {
        // Computed property key: `[expr]: pattern`
        const afterBracket = skipUntilTopLevelSeparator(sig, pos + 1, new Set(["]"]));
        pos = sig[afterBracket]?.value === "]" ? afterBracket + 1 : afterBracket;
        if (sig[pos]?.value === ":") {
          pos = parseBindingPattern(sig, pos + 1, out);
        }
      } else if (sig[pos + 1]?.value === ":") {
        // Renamed property: `key: pattern`
        pos = parseBindingPattern(sig, pos + 2, out);
      } else if (cur.kind === "ident") {
        // Shorthand property: `{ a }` or `{ a = defaultVal }`
        out.push(cur.value);
        pos++;
      } else {
        pos++;
      }
      if (sig[pos]?.value === "=") {
        pos = skipUntilTopLevelSeparator(sig, pos + 1, new Set([",", "}"]));
      }
    }
    return sig[pos]?.value === "}" ? pos + 1 : pos;
  }

  if (tok.value === "[") {
    let pos = startPos + 1;
    while (pos < sig.length && sig[pos].value !== "]") {
      const cur = sig[pos];
      if (cur.value === ",") {
        pos++;
        continue;
      }
      if (cur.value === "...") {
        pos = parseBindingPattern(sig, pos + 1, out);
        pos = skipUntilTopLevelSeparator(sig, pos, new Set([",", "]"]));
        continue;
      }
      pos = parseBindingPattern(sig, pos, out);
      if (sig[pos]?.value === "=") {
        pos = skipUntilTopLevelSeparator(sig, pos + 1, new Set([",", "]"]));
      }
    }
    return sig[pos]?.value === "]" ? pos + 1 : pos;
  }

  return startPos + 1;
}

/**
 * Extracts all top-level declared binding names (`const`/`let`/`var` including object & array
 * destructuring, `function`, `async function`, `class`), deduplicated and excluding reserved words,
 * `db`, and `__shell`.
 */
export function extraerDeclaracionesTopLevel(code: string): string[] {
  const statements = dividirSentenciasTopLevel(code);
  const collected: string[] = [];

  for (const stmt of statements) {
    const sig = tokenizeJs(stmt).filter((t) => t.kind !== "ws" && t.kind !== "comment");
    if (sig.length === 0) continue;

    const first = sig[0];
    if (first.kind !== "ident") continue;

    if (first.value === "const" || first.value === "let" || first.value === "var") {
      let pos = 1;
      while (pos < sig.length) {
        pos = parseBindingPattern(sig, pos, collected);
        if (sig[pos]?.value === "=") {
          pos = skipUntilTopLevelSeparator(sig, pos + 1, new Set([",", ";"]));
        }
        if (sig[pos]?.value === ",") {
          pos++;
          continue;
        }
        break;
      }
      continue;
    }

    if (first.value === "function") {
      let pos = 1;
      if (sig[pos]?.value === "*") pos++;
      if (sig[pos]?.kind === "ident") {
        collected.push(sig[pos].value);
      }
      continue;
    }

    if (first.value === "async" && sig[1]?.kind === "ident" && sig[1].value === "function") {
      let pos = 2;
      if (sig[pos]?.value === "*") pos++;
      if (sig[pos]?.kind === "ident") {
        collected.push(sig[pos].value);
      }
      continue;
    }

    if (first.value === "class" && sig[1]?.kind === "ident" && sig[1].value !== "extends") {
      collected.push(sig[1].value);
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of collected) {
    if (!name || EXCLUDED_DECLARATION_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/**
 * Rewrites top-level block-scoped declarations (`const`, `let`, `class`, `async function`,
 * `function*`) to function-scoped `var` bindings so a surrounding `try { ... } finally { ... }`
 * inside the cell's async IIFE can still export them to `globalThis`.
 */
function promoverDeclaracionesEnSentencia(stmt: string): string {
  const all = tokenizeJs(stmt);
  const sig = all.filter((t) => t.kind !== "ws" && t.kind !== "comment");
  if (sig.length === 0) return stmt;

  const first = sig[0];
  if (first.kind !== "ident") return stmt;

  if (first.value === "const" || first.value === "let") {
    return stmt.slice(0, first.start) + "var" + stmt.slice(first.end);
  }

  if (first.value === "class" && sig[1]?.kind === "ident" && sig[1].value !== "extends") {
    const rewritten = stmt.slice(0, first.start) + `var ${sig[1].value} = ` + stmt.slice(first.start);
    return rewritten.trimEnd().endsWith(";") ? rewritten : `${rewritten};`;
  }

  if (first.value === "async" && sig[1]?.kind === "ident" && sig[1].value === "function") {
    let pos = 2;
    if (sig[pos]?.value === "*") pos++;
    if (sig[pos]?.kind === "ident") {
      const rewritten =
        stmt.slice(0, first.start) + `var ${sig[pos].value} = ` + stmt.slice(first.start);
      return rewritten.trimEnd().endsWith(";") ? rewritten : `${rewritten};`;
    }
  }

  if (first.value === "function" && sig[1]?.value === "*" && sig[2]?.kind === "ident") {
    const rewritten = stmt.slice(0, first.start) + `var ${sig[2].value} = ` + stmt.slice(first.start);
    return rewritten.trimEnd().endsWith(";") ? rewritten : `${rewritten};`;
  }

  return stmt;
}

function envolverConPersistencia(body: string, nombres: readonly string[]): string {
  if (nombres.length === 0) {
    return `(async () => {\n${body}\n})()`;
  }
  const exportLines = nombres.map((n) => `try { globalThis.${n} = ${n}; } catch {}`).join("\n");
  return `(async () => {\ntry {\n${body}\n} finally {\n${exportLines}\n}\n})()`;
}

/**
 * Preprocesses a Mongo Shell (JS) script into an async IIFE that:
 * 1) translates `show dbs`, `show collections`, `use <db>`,
 * 2) auto-awaits un-awaited async shell calls in async scopes,
 * 3) returns the value of the last top-level expression if applicable,
 * 4) optionally persists top-level bindings onto `globalThis` across notebook cells.
 */
export function transformarScriptMongoShell(
  raw: string,
  opciones?: { persistirVariables?: boolean }
): string {
  const pass1 = aplicarComandosShell(raw);
  const pass2 = autoAwaitShell(pass1);
  const statements = dividirSentenciasTopLevel(pass2);
  const persistir = Boolean(opciones?.persistirVariables);
  const nombres = persistir ? extraerDeclaracionesTopLevel(pass2) : [];

  const promotedStatements =
    persistir && nombres.length > 0 ? statements.map(promoverDeclaracionesEnSentencia) : statements;
  const unwrappedBody =
    persistir && nombres.length > 0 ? promotedStatements.join("\n") : pass2;

  if (statements.length === 0) {
    return `(async () => {\n${pass2}\n})()`;
  }

  const last = statements[statements.length - 1];
  const unwrapped = persistir
    ? envolverConPersistencia(unwrappedBody, nombres)
    : `(async () => {\n${pass2}\n})()`;

  if (startsWithNoReturnKeyword(last)) {
    return unwrapped;
  }

  const exprBody = stripTrailingSemicolons(last);
  const prefix = promotedStatements.slice(0, -1).join("\n");
  const returnBody = prefix ? `${prefix}\nreturn (\n${exprBody}\n);` : `return (\n${exprBody}\n);`;
  const wrapped = persistir
    ? envolverConPersistencia(returnBody, nombres)
    : `(async () => {\n${returnBody}\n})()`;

  try {
    new vm.Script(wrapped);
    return wrapped;
  } catch (err) {
    if (err instanceof SyntaxError) {
      return unwrapped;
    }
    throw err;
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { extractInsertInlayHints, type SqlInlayHint } from "./sql-inlay-hints";
import type { SchemaNode } from "./types";

function slices(text: string, hints: SqlInlayHint[]): Array<{ label: string; value: string }> {
  return hints.map((h) => ({
    label: h.label,
    value: text.slice(h.offset, h.offset + 20),
  }));
}

function assertHintStarts(
  text: string,
  hints: SqlInlayHint[],
  expected: Array<{ label: string; startsWith: string }>
) {
  assert.equal(hints.length, expected.length, `Expected ${expected.length} hints, got ${hints.length}: ${JSON.stringify(slices(text, hints))}`);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(hints[i].label, expected[i].label, `Hint #${i} label mismatch`);
    const actual = text.slice(hints[i].offset, hints[i].offset + expected[i].startsWith.length);
    assert.equal(actual, expected[i].startsWith, `Hint #${i} (${expected[i].label}) offset mismatch: got ${JSON.stringify(actual)}`);
  }
}

const USER_QUERY = `INSERT INTO invoices_company (
    name,
    serie,
    abbreviation,
    concept_code,
    account_id,
    config_id,
    clave,
    ruta_datos,
    usar_datos_reales_tea
) VALUES (
    'ALO241018B52',
    '1017',
    'ARC',
    '070',
    140,
    1,
    'Ambra2026$',
    '\\\\SEVR-CONT\\Compacw\\Empresas\\AMBRA TELECOM',
    FALSE
);`;

const EXPECTED_USER_HINTS = [
  { label: "name", startsWith: "'ALO241018B52'" },
  { label: "serie", startsWith: "'1017'" },
  { label: "abbreviation", startsWith: "'ARC'" },
  { label: "concept_code", startsWith: "'070'" },
  { label: "account_id", startsWith: "140" },
  { label: "config_id", startsWith: "1" },
  { label: "clave", startsWith: "'Ambra2026$'" },
  { label: "ruta_datos", startsWith: "'\\\\SEVR-CONT\\Compacw\\Empresas\\AMBRA TELECOM'" },
  { label: "usar_datos_reales_tea", startsWith: "FALSE" },
];

for (const dialecto of ["postgres", "mysql", "standard"] as const) {
  test(`exact user query emits all 9 exact value offsets in ${dialecto}`, () => {
    const hints = extractInsertInlayHints(USER_QUERY, { dialecto });
    assertHintStarts(USER_QUERY, hints, EXPECTED_USER_HINTS);
  });
}

test("backslash at end of string in postgres/standard does not escape closing quote", () => {
  const sql = "INSERT INTO paths (win, ok) VALUES ('C:\\path\\', 'yes');";
  const pgHints = extractInsertInlayHints(sql, { dialecto: "postgres" });
  const stdHints = extractInsertInlayHints(sql, { dialecto: "standard" });
  const expected = [
    { label: "win", startsWith: "'C:\\path\\'" },
    { label: "ok", startsWith: "'yes'" },
  ];
  assertHintStarts(sql, pgHints, expected);
  assertHintStarts(sql, stdHints, expected);
});

test("multi-row VALUES and MySQL VALUE synonym", () => {
  const multi = "INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');";
  assertHintStarts(multi, extractInsertInlayHints(multi), [
    { label: "id", startsWith: "1" },
    { label: "name", startsWith: "'Alice'" },
    { label: "id", startsWith: "2" },
    { label: "name", startsWith: "'Bob'" },
  ]);

  const mysqlValue = "INSERT INTO users (id, name) VALUE (10, 'Charlie');";
  assertHintStarts(mysqlValue, extractInsertInlayHints(mysqlValue, { dialecto: "mysql" }), [
    { label: "id", startsWith: "10" },
    { label: "name", startsWith: "'Charlie'" },
  ]);
});

test("complex expressions, arrays, casts, dollar-quotes, comments, and E-strings", () => {
  const sql = `INSERT INTO items (
    fallback,
    sub_id,
    nums,
    tricky_arr,
    meta,
    doc,
    note,
    commented_block,
    commented_line,
    esc
  ) VALUES (
    COALESCE(a, b),
    (SELECT id FROM t LIMIT 1),
    ARRAY[1, 2, 3],
    ARRAY['a]b', 2],
    '{}'::jsonb,
    $$a, b$$,
    'it''s, ok',
    /* note */ 'val1',
    -- note
    'val2',
    E'a\\'b'
  );`;
  assertHintStarts(sql, extractInsertInlayHints(sql, { dialecto: "postgres" }), [
    { label: "fallback", startsWith: "COALESCE(a, b)" },
    { label: "sub_id", startsWith: "(SELECT id FROM t LIMIT 1)" },
    { label: "nums", startsWith: "ARRAY[1, 2, 3]" },
    { label: "tricky_arr", startsWith: "ARRAY['a]b', 2]" },
    { label: "meta", startsWith: "'{}'::jsonb" },
    { label: "doc", startsWith: "$$a, b$$" },
    { label: "note", startsWith: "'it''s, ok'" },
    { label: "commented_block", startsWith: "'val1'" },
    { label: "commented_line", startsWith: "'val2'" },
    { label: "esc", startsWith: "E'a\\'b'" },
  ]);
});

test("dialect variants: INSERT IGNORE, REPLACE INTO vs REPLACE(), quoted identifiers, clauses", () => {
  const ignore = "INSERT IGNORE INTO t (a, b) VALUES (1, 2);";
  assertHintStarts(ignore, extractInsertInlayHints(ignore, { dialecto: "mysql" }), [
    { label: "a", startsWith: "1" },
    { label: "b", startsWith: "2" },
  ]);

  const replaceInto = "REPLACE LOW_PRIORITY INTO t (`a b`, `c`) VALUES (1, 'x');";
  assertHintStarts(replaceInto, extractInsertInlayHints(replaceInto, { dialecto: "mysql" }), [
    { label: "a b", startsWith: "1" },
    { label: "c", startsWith: "'x'" },
  ]);

  const replaceFn = "SELECT REPLACE(a, 'b', 'c') FROM t;";
  assert.deepEqual(extractInsertInlayHints(replaceFn), []);

  const brackets = "INSERT INTO [dbo].[my table] ([first col], [second col]) VALUES ('x', 42);";
  assertHintStarts(brackets, extractInsertInlayHints(brackets), [
    { label: "first col", startsWith: "'x'" },
    { label: "second col", startsWith: "42" },
  ]);

  const pgClauses = `INSERT INTO public.t AS target ("id", "name")
    OVERRIDING SYSTEM VALUE
    VALUES (1, 'ok')
    ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name"
    RETURNING *;`;
  assertHintStarts(pgClauses, extractInsertInlayHints(pgClauses, { dialecto: "postgres" }), [
    { label: "id", startsWith: "1" },
    { label: "name", startsWith: "'ok'" },
  ]);

  const mysqlHashComment = "INSERT INTO t (a, b) VALUES (\n  # hash comment\n  1,\n  2\n);";
  assertHintStarts(mysqlHashComment, extractInsertInlayHints(mysqlHashComment, { dialecto: "mysql" }), [
    { label: "a", startsWith: "1" },
    { label: "b", startsWith: "2" },
  ]);

  const sqlServerOutput = "INSERT TOP (10) INTO dbo.t (a, b) OUTPUT INSERTED.a VALUES (1, 2);";
  assertHintStarts(sqlServerOutput, extractInsertInlayHints(sqlServerOutput), [
    { label: "a", startsWith: "1" },
    { label: "b", startsWith: "2" },
  ]);
});

test("incomplete and mismatched tuples while editing", () => {
  const unclosed = "INSERT INTO t (a, b) VALUES ('x', 'y'";
  assertHintStarts(unclosed, extractInsertInlayHints(unclosed), [
    { label: "a", startsWith: "'x'" },
    { label: "b", startsWith: "'y'" },
  ]);

  const emptySlot = "INSERT INTO t (a, b, c) VALUES ('x', , 'z');";
  assertHintStarts(emptySlot, extractInsertInlayHints(emptySlot), [
    { label: "a", startsWith: "'x'" },
    { label: "c", startsWith: "'z'" },
  ]);

  const trailingComma = "INSERT INTO t (a, b) VALUES ('x', );";
  assertHintStarts(trailingComma, extractInsertInlayHints(trailingComma), [
    { label: "a", startsWith: "'x'" },
  ]);

  const extraValues = "INSERT INTO t (a) VALUES (1, 2, 3);";
  assertHintStarts(extraValues, extractInsertInlayHints(extraValues), [
    { label: "a", startsWith: "1" },
  ]);

  const fewerValues = "INSERT INTO t (a, b, c) VALUES (1);";
  assertHintStarts(fewerValues, extractInsertInlayHints(fewerValues), [
    { label: "a", startsWith: "1" },
  ]);

  const insertSelect = "INSERT INTO t (a, b) SELECT x, y FROM s;";
  assert.deepEqual(extractInsertInlayHints(insertSelect), []);
});

test("schema fallback when explicit column list is omitted", () => {
  const schema: SchemaNode[] = [
    {
      name: "public",
      routines: [],
      triggers: [],
      tables: [
        {
          name: "invoices_company",
          type: "table",
          columns: [
            { name: "id", type: "int", isPrimaryKey: true, nullable: false },
            { name: "name", type: "text", isPrimaryKey: false, nullable: false },
            { name: "active", type: "bool", isPrimaryKey: false, nullable: false },
          ],
        },
      ],
    },
  ];
  const sql = "INSERT INTO invoices_company VALUES (1, 'Acme', TRUE);";
  assertHintStarts(sql, extractInsertInlayHints(sql, { schema, defaultSchema: "public" }), [
    { label: "id", startsWith: "1" },
    { label: "name", startsWith: "'Acme'" },
    { label: "active", startsWith: "TRUE" },
  ]);
  assert.deepEqual(extractInsertInlayHints(sql), []);
});

test("multiple statements and ignoring INSERT inside strings or comments", () => {
  const sql = `
    -- INSERT INTO ignored_line (a) VALUES (1);
    /* INSERT INTO ignored_block (a) VALUES (2); */
    SELECT 'INSERT INTO ignored_str (a) VALUES (3)';
    INSERT INTO first_t (x) VALUES (10);
    INSERT INTO second_t (y, z) VALUES ('a', 'b');
  `;
  assertHintStarts(sql, extractInsertInlayHints(sql), [
    { label: "x", startsWith: "10" },
    { label: "y", startsWith: "'a'" },
    { label: "z", startsWith: "'b'" },
  ]);
});

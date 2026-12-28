import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  dividirSentenciasTopLevel,
  extraerDeclaracionesTopLevel,
  transformarScriptMongoShell,
} from "./mongo-shell-transform";

test("Pass 1: traduce show dbs, show collections y use <db> en nivel superior", () => {
  const out = transformarScriptMongoShell(
    [
      "show dbs",
      "use tae-api",
      'use "mi base"',
      "use 'otra_base'",
      "show tables",
      "show collections",
    ].join("\n")
  );

  assert.match(out, /await __shell\.showDbs\(\);/);
  assert.match(out, /db = __shell\.use\("tae-api"\);/);
  assert.match(out, /db = __shell\.use\("mi base"\);/);
  assert.match(out, /db = __shell\.use\("otra_base"\);/);
  assert.match(out, /await __shell\.showCollections\(\);/);
});

test("Pass 1: no transforma show/use dentro de strings, comentarios o bloques", () => {
  const out = transformarScriptMongoShell(
    [
      'const a = "show dbs";',
      "const b = `\nuse fake_db\nshow collections\n`;",
      "// use commented_db",
      "if (true) {",
      "  // show dbs",
      "}",
    ].join("\n")
  );

  assert.equal(out.includes('__shell.use("fake_db")'), false);
  assert.equal(out.includes('__shell.use("commented_db")'), false);
  assert.equal(out.includes("__shell.showDbs()"), false);
  assert.equal(out.includes("__shell.showCollections()"), false);
});

test("Pass 2: auto-await en llamadas async del shell y cadenas encadenadas", () => {
  const out = transformarScriptMongoShell(
    [
      "const one = db.users.findOne({ active: true });",
      "const arr = db.users.find().sort({ _id: -1 }).limit(5).toArray();",
      'const sib = db.getSiblingDB("analytics").events.countDocuments({});',
      'const idx = db["items"].distinct("type");',
      "const c = db.users.find().count();",
      "const already = await db.users.findOne({});",
    ].join("\n")
  );

  assert.match(out, /const one = await db\.users\.findOne\(\{ active: true \}\);/);
  assert.match(out, /const arr = await db\.users\.find\(\)\.sort\(\{ _id: -1 \}\)\.limit\(5\)\.toArray\(\);/);
  assert.match(out, /const sib = await db\.getSiblingDB\("analytics"\)\.events\.countDocuments\(\{\}\);/);
  assert.match(out, /const idx = await db\["items"\]\.distinct\("type"\);/);
  assert.match(out, /const c = await db\.users\.find\(\)\.count\(\);/);
  assert.match(out, /const already = await db\.users\.findOne\(\{\}\);/);
  assert.equal(out.includes("await await"), false);
});

test("Pass 2: DB_ROOTED_ASYNC_METHODS no toca Array.map/forEach ni Set.size", () => {
  const out = transformarScriptMongoShell(
    [
      "const docs = db.users.find().toArray();",
      "const names = docs.map(d => d.name);",
      "names.forEach(n => print(n));",
      "const mapped = db.users.find().map(d => d._id);",
    ].join("\n")
  );

  assert.match(out, /const docs = await db\.users\.find\(\)\.toArray\(\);/);
  assert.match(out, /const names = docs\.map\(d => d\.name\);/);
  assert.match(out, /names\.forEach\(n => print\(n\)\);/);
  assert.match(out, /const mapped = await db\.users\.find\(\)\.map\(d => d\._id\);/);
});

test("Pass 2: nunca inserta await dentro de funciones síncronas ni callbacks flecha síncronos", () => {
  const out = transformarScriptMongoShell(
    [
      "function syncFn() { return db.users.findOne({}); }",
      "const syncArrow = (x) => db.users.findOne({ x });",
      "db.users.find().forEach(doc => { db.audit.insertOne(doc); });",
      "async function asyncFn() { return db.users.findOne({}); }",
      "const asyncArrow = async (x) => db.users.findOne({ x });",
    ].join("\n")
  );

  assert.match(out, /function syncFn\(\) \{ return db\.users\.findOne\(\{\}\); \}/);
  assert.match(out, /const syncArrow = \(x\) => db\.users\.findOne\(\{ x \}\);/);
  assert.match(out, /await db\.users\.find\(\)\.forEach\(doc => \{ db\.audit\.insertOne\(doc\); \}\);/);
  assert.match(out, /async function asyncFn\(\) \{ return await db\.users\.findOne\(\{\}\); \}/);
  assert.match(out, /const asyncArrow = async \(x\) => await db\.users\.findOne\(\{ x \}\);/);
});

test("Pass 2: auto-await dentro de interpolación de template literal", () => {
  const out = transformarScriptMongoShell("print(`Total: ${db.users.countDocuments({})}`);");
  assert.match(out, /print\(`Total: \$\{await db\.users\.countDocuments\(\{\}\)\}`\)/);
});

test("Pass 3: devuelve la última expresión incluso sin punto y coma (ASI)", () => {
  const out = transformarScriptMongoShell(
    [
      "const n = db.users.countDocuments()",
      'print("Total:", n)',
      "db.users.find().limit(2)",
    ].join("\n")
  );

  assert.doesNotThrow(() => new vm.Script(out));
  assert.match(out, /return \(\ndb\.users\.find\(\)\.limit\(2\)\n\);/);
});

test("Pass 3: respeta cadenas multilínea, regexes y literales de objeto", () => {
  const chain = transformarScriptMongoShell(
    [
      "db.users",
      "  .find({ name: /a\\/b/i })",
      "  .limit(5)",
    ].join("\n")
  );
  assert.doesNotThrow(() => new vm.Script(chain));
  assert.match(chain, /return \(\ndb\.users\s+\.find\(\{ name: \/a\\\/b\/i \}\)\s+\.limit\(5\)\n\);/);

  const obj = transformarScriptMongoShell("{ ok: 1, total: 2 }");
  assert.doesNotThrow(() => new vm.Script(obj));
  assert.match(obj, /return \(\n\{ ok: 1, total: 2 \}\n\);/);
});

test("Pass 3: no envuelve declaraciones ni control de flujo en return (...)", () => {
  const decl = transformarScriptMongoShell("const x = 42;");
  assert.doesNotThrow(() => new vm.Script(decl));
  assert.equal(decl.includes("return ("), false);

  const loop = transformarScriptMongoShell("for (let i = 0; i < 3; i++) { print(i); }");
  assert.doesNotThrow(() => new vm.Script(loop));
  assert.equal(loop.includes("return ("), false);

  // Block statement fallback when return (...) fails syntax check
  const blockStmt = transformarScriptMongoShell("{ const x = 1; }");
  assert.doesNotThrow(() => new vm.Script(blockStmt));
  assert.equal(blockStmt.includes("return ("), false);
});

test("dividirSentenciasTopLevel divide sentencias respetando bloques, strings y comentarios", () => {
  const stmts = dividirSentenciasTopLevel(
    [
      'const a = "uno; dos"; // comentario',
      "const b = { x: 1, y: 2 }",
      "/* bloque ; */",
      "db.col.find({ ok: true }).limit(3);",
    ].join("\n")
  );
  assert.equal(stmts.length, 3);
  assert.equal(stmts[0], 'const a = "uno; dos";');
  assert.equal(stmts[1], "const b = { x: 1, y: 2 }");
  assert.equal(stmts[2], "db.col.find({ ok: true }).limit(3);");
});

test("extraerDeclaracionesTopLevel extrae const/let/var, destructuring, function, async function y class", () => {
  const names = extraerDeclaracionesTopLevel(
    [
      "const a = 1, b = 2;",
      "let { x, y: alias = 10, deep: { nested }, ...rest } = source;",
      "var [first, , second = 3, ...tail] = arr;",
      "function helper(v) { const localOnly = 1; return v + localOnly; }",
      "async function fetchAll() { return []; }",
      "class Repo { constructor() {} }",
      'const str = "const fake = 1";',
      "const tpl = `let fakeTpl = 2`;",
      "if (true) { const blockScoped = 99; }",
      "for (let i = 0; i < 3; i++) { var insideLoop = i; }",
      "const db = 1; const __shell = 2; const a = 99;",
    ].join("\n")
  );

  assert.deepEqual(names, [
    "a",
    "b",
    "x",
    "alias",
    "nested",
    "rest",
    "first",
    "second",
    "tail",
    "helper",
    "fetchAll",
    "Repo",
    "str",
    "tpl",
  ]);
});

test("transformarScriptMongoShell con persistirVariables exporta bindings a globalThis", async () => {
  const out = transformarScriptMongoShell(
    [
      "const total = 10;",
      "let { a, b: [c] } = { a: 5, b: [7] };",
      "function suma(n) { return total + a + c + n; }",
      "async function asyncVal() { return 3; }",
      "class Box { get() { return 2; } }",
      "suma(1) + (await asyncVal()) + new Box().get()",
    ].join("\n"),
    { persistirVariables: true }
  );

  assert.match(out, /try \{/);
  assert.match(out, /finally \{/);
  assert.match(out, /globalThis\.total = total;/);

  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  const res = await (new vm.Script(out).runInContext(sandbox) as Promise<number>);
  assert.equal(res, 28);
  assert.equal(sandbox.total, 10);
  assert.equal(sandbox.a, 5);
  assert.equal(sandbox.c, 7);
  assert.equal(typeof sandbox.suma, "function");
  assert.equal(typeof sandbox.asyncVal, "function");
  assert.equal(typeof sandbox.Box, "function");
});

test("transformarScriptMongoShell con persistirVariables mantiene fallback sin return cuando hay SyntaxError", () => {
  const out = transformarScriptMongoShell("const ok = 1;\n{ const inner = 2; }", {
    persistirVariables: true,
  });
  assert.doesNotThrow(() => new vm.Script(out));
  assert.equal(out.includes("return ("), false);
  assert.match(out, /globalThis\.ok = ok;/);
});

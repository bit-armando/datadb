import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  celdasDesdeConsultaGuardada,
  etiquetaModoGuardado,
  modoMongoDeConsultaGuardada,
  serializarCeldasComoTexto,
} from "./mongo-notebook";

describe("mongo-notebook helpers", () => {
  test("serializarCeldasComoTexto maneja vacía, una celda y múltiples celdas", () => {
    assert.equal(serializarCeldasComoTexto([]), "");
    assert.equal(serializarCeldasComoTexto([{ id: "c1", code: "   \n  " }]), "");
    assert.equal(
      serializarCeldasComoTexto([{ id: "c1", code: "  db.users.find({})  " }]),
      "db.users.find({})"
    );
    assert.equal(
      serializarCeldasComoTexto([
        { id: "c1", code: "const n = 1;" },
        { id: "c2", code: "   " },
        { id: "c3", code: "print(n);" },
      ]),
      "const n = 1;\n\n// --- Celda 3 ---\nprint(n);"
    );
  });

  test("celdasDesdeConsultaGuardada clona celdas guardadas o envuelve sql", () => {
    const original = [{ id: "a", code: "use app" }, { id: "b", code: "show collections" }];
    const cloned = celdasDesdeConsultaGuardada({
      sql: "ignored",
      mode: "mongo-shell",
      cells: original,
    });
    assert.deepEqual(cloned, original);
    cloned[0].code = "mutated";
    assert.equal(original[0].code, "use app");

    assert.deepEqual(
      celdasDesdeConsultaGuardada({ sql: "db.users.find({})", mode: "mongo-shell" }),
      [{ id: "cell-1", code: "db.users.find({})" }]
    );
    assert.deepEqual(
      celdasDesdeConsultaGuardada({ sql: "db.users.find({})", mode: "mongo-shell", cells: [] }),
      [{ id: "cell-1", code: "db.users.find({})" }]
    );
  });

  test("modoMongoDeConsultaGuardada distingue consulta vs shell", () => {
    assert.equal(modoMongoDeConsultaGuardada({ mode: "mongo-shell" }), "shell");
    assert.equal(
      modoMongoDeConsultaGuardada({ cells: [{ id: "1", code: "print(1)" }] }),
      "shell"
    );
    assert.equal(modoMongoDeConsultaGuardada({ mode: "mongo-consulta" }), "consulta");
    assert.equal(modoMongoDeConsultaGuardada({}), "consulta");
  });

  test("etiquetaModoGuardado devuelve badges compactos o null", () => {
    assert.equal(
      etiquetaModoGuardado({
        mode: "mongo-shell",
        cells: [
          { id: "1", code: "a" },
          { id: "2", code: "b" },
          { id: "3", code: "c" },
        ],
      }),
      "JS · 3 celdas"
    );
    assert.equal(
      etiquetaModoGuardado({ mode: "mongo-shell", cells: [{ id: "1", code: "a" }] }),
      "JS Notebook"
    );
    assert.equal(etiquetaModoGuardado({ mode: "mongo-shell" }), "JS Notebook");
    assert.equal(etiquetaModoGuardado({ mode: "mongo-consulta" }), "Consulta");
    assert.equal(etiquetaModoGuardado({ mode: "sql" }), null);
    assert.equal(etiquetaModoGuardado({}), null);
  });
});

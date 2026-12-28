/**
 * Driver de MongoDB — lo que se puede probar sin servidor: la URI y que las operaciones que
 * TODAVÍA no existen fallen con un mensaje honesto en vez de devolver algo vacío.
 *
 * La conexión real (TLS por archivos + túnel SSH) se verificó contra un `mongod` con
 * `--tlsMode requireTLS` y un salto OpenSSH: ver `.planning/phases/phase-80/PLAN.md`, que guarda la
 * receta del banco de pruebas.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { construirOpcionesBase, construirUri, MongodbDriver } from "./mongodb";
import type { ConnectionProfile } from "@/lib/types";

const SIN_VISTA = /la vista de consultas todavía no está/;

const perfil: ConnectionProfile = {
  id: "x",
  name: "Mongo",
  type: "mongodb",
  host: "127.0.0.1",
  port: 27017,
  user: "datadb",
  password: "secreta",
  database: "sonda",
  readOnly: false,
};

test("la URI no lleva credenciales: van por `auth`, que las escapa el driver", () => {
  const uri = construirUri({ host: "127.0.0.1", port: 52981, database: "sonda" });
  assert.equal(uri, "mongodb://127.0.0.1:52981/sonda");
  assert.equal(uri.includes("secreta"), false);
});

test("sin base la URI no acaba en barra; con espacios se codifica", () => {
  assert.equal(construirUri({ host: "h", port: 1 }), "mongodb://h:1");
  assert.equal(construirUri({ host: "h", port: 1, database: "  " }), "mongodb://h:1");
  assert.equal(construirUri({ host: "h", port: 1, database: "mi base" }), "mongodb://h:1/mi%20base");
});

test("la URI recorta espacios del host y envuelve IPv6 sin corchetes", () => {
  assert.equal(construirUri({ host: "  10.0.0.5  ", port: 27017 }), "mongodb://10.0.0.5:27017");
  assert.equal(construirUri({ host: "::1", port: 27017 }), "mongodb://[::1]:27017");
  assert.equal(construirUri({ host: " [::1] ", port: 27017 }), "mongodb://[::1]:27017");
});

test("construirOpcionesBase omite auth y authSource cuando no hay usuario", () => {
  for (const user of ["", "   "]) {
    const opciones = construirOpcionesBase({ user, password: "ignorable" });
    assert.equal(opciones.auth, undefined);
    assert.equal(opciones.authSource, undefined);
    assert.equal(opciones.serverSelectionTimeoutMS, 15_000);
    assert.equal(opciones.connectTimeoutMS, 15_000);
    assert.equal(opciones.maxPoolSize, 4);
  }
});

test("construirOpcionesBase incluye auth y authSource='admin' cuando hay usuario", () => {
  const opciones = construirOpcionesBase({ user: "datadb", password: "secreta" });
  assert.deepEqual(opciones.auth, { username: "datadb", password: "secreta" });
  assert.equal(opciones.authSource, "admin");
});

test("construirOpcionesBase omite retryWrites cuando es undefined o true, y lo fija en false al desactivarlo", () => {
  const omitido = construirOpcionesBase({ user: "", password: "" });
  assert.equal("retryWrites" in omitido, false);
  assert.equal(omitido.retryWrites, undefined);

  const habilitado = construirOpcionesBase({ user: "", password: "", retryWrites: true });
  assert.equal("retryWrites" in habilitado, false);
  assert.equal(habilitado.retryWrites, undefined);

  const deshabilitado = construirOpcionesBase({ user: "", password: "", retryWrites: false });
  assert.equal(deshabilitado.retryWrites, false);
});

test("las operaciones SQL fallan con el mensaje de la vista pendiente, sin intentar conectar", async () => {
  const d = new MongodbDriver(perfil);
  await assert.rejects(() => d.executeQuery(), SIN_VISTA);
  await assert.rejects(() => d.executeBatch(), SIN_VISTA);
  await assert.rejects(() => d.getTableDdl(), SIN_VISTA);
  await assert.rejects(() => d.getRoutineDdl(), SIN_VISTA);
  await assert.rejects(() => d.getTriggerDdl(), SIN_VISTA);
  await assert.rejects(() => d.explainQuery(), SIN_VISTA);
  // Cancelar sin consultas en curso no es un error: no hay nada que matar.
  await d.cancelQuery();
});

test("TLS mal configurado se explica antes de abrir el socket", async () => {
  const d = new MongodbDriver({
    ...perfil,
    tls: { mode: "verificar-ca" },
  });
  await assert.rejects(() => d.testConnection(), /TLS: falta el archivo de CA/);
});

test("el túnel sin host también se rechaza con un mensaje que nombra el campo", async () => {
  const d = new MongodbDriver({
    ...perfil,
    ssh: { enabled: true, host: "", port: 22, user: "", auth: "password" },
  });
  await assert.rejects(() => d.testConnection(), /SSH: falta el host del salto/);
});

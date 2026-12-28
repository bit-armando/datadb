import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { BSON, type MongoClient } from "mongodb";
import {
  ejecutarMongoShell,
  reiniciarKernelMongoShell,
  serializarValorShell,
} from "./mongo-shell";

function createMockCursor<T extends Record<string, unknown>>(docs: T[], tracker?: { lastLimit?: number; lastSort?: unknown; lastSkip?: number }) {
  let limitVal: number | undefined;
  let skipVal = 0;
  let closed = false;
  let idx = 0;

  const sliceDocs = () => {
    const start = skipVal;
    const end = limitVal !== undefined ? start + limitVal : docs.length;
    return docs.slice(start, end);
  };

  const cursor = {
    sort(spec: unknown) {
      if (tracker) tracker.lastSort = spec;
      return cursor;
    },
    limit(n: number) {
      limitVal = n;
      if (tracker) tracker.lastLimit = n;
      return cursor;
    },
    skip(n: number) {
      skipVal = n;
      if (tracker) tracker.lastSkip = n;
      return cursor;
    },
    async toArray() {
      return sliceDocs();
    },
    async hasNext() {
      return !closed && idx < sliceDocs().length;
    },
    async next() {
      const list = sliceDocs();
      if (closed || idx >= list.length) return null;
      return list[idx++];
    },
    async explain() {
      return { queryPlanner: { namespace: "test.users" } };
    },
    async close() {
      closed = true;
    },
  };
  return cursor;
}

function createMockClient(opts?: {
  docs?: Record<string, unknown>[];
  databases?: { name: string; sizeOnDisk: number; empty: boolean }[];
  collections?: Record<string, string[]>;
  tracker?: {
    lastDb?: string;
    lastCol?: string;
    lastLimit?: number;
    lastSort?: unknown;
    lastSkip?: number;
    lastCommand?: unknown;
    lastAdminCommand?: unknown;
    inserted?: unknown[];
  };
}): MongoClient {
  const docs = opts?.docs ?? [
    { _id: new BSON.ObjectId("650000000000000000000001"), name: "Ana", age: 30 },
    { _id: new BSON.ObjectId("650000000000000000000002"), name: "Luis", age: 25 },
  ];
  const databases = opts?.databases ?? [
    { name: "admin", sizeOnDisk: 1024, empty: false },
    { name: "app", sizeOnDisk: 4096, empty: false },
    { name: "other", sizeOnDisk: 2048, empty: false },
  ];
  const collections = opts?.collections ?? {
    app: ["users", "orders"],
    other: ["logs"],
  };
  const tracker = opts?.tracker ?? {};

  const fakeClient = {
    db(dbName: string) {
      tracker.lastDb = dbName;
      return {
        admin() {
          return {
            async listDatabases() {
              return { databases };
            },
          };
        },
        listCollections() {
          const names = (collections[dbName] ?? []).map((name) => ({ name, type: "collection" }));
          return {
            async toArray() {
              return names;
            },
          };
        },
        async stats() {
          return { db: dbName, collections: (collections[dbName] ?? []).length };
        },
        async command(cmd: unknown) {
          if (dbName === "admin") tracker.lastAdminCommand = cmd;
          else tracker.lastCommand = cmd;
          return { ok: 1, cmd };
        },
        async createCollection(name: string) {
          return { name };
        },
        async dropDatabase() {
          return true;
        },
        collection(colName: string) {
          tracker.lastCol = colName;
          return {
            find(_filter: unknown, findOpts?: { limit?: number; skip?: number; sort?: unknown }) {
              if (findOpts?.limit !== undefined) tracker.lastLimit = findOpts.limit;
              if (findOpts?.skip !== undefined) tracker.lastSkip = findOpts.skip;
              if (findOpts?.sort !== undefined) tracker.lastSort = findOpts.sort;
              const c = createMockCursor(docs, tracker);
              if (findOpts?.skip !== undefined) c.skip(findOpts.skip);
              if (findOpts?.limit !== undefined) c.limit(findOpts.limit);
              return c;
            },
            async findOne() {
              return docs[0] ?? null;
            },
            aggregate(pipeline: unknown[]) {
              const limitStage = pipeline.find(
                (s): s is { $limit: number } =>
                  typeof s === "object" && s !== null && "$limit" in s
              );
              const countStage = pipeline.find(
                (s): s is { $count: string } =>
                  typeof s === "object" && s !== null && "$count" in s
              );
              if (countStage) {
                return createMockCursor([{ [countStage.$count]: docs.length }], tracker);
              }
              return createMockCursor(
                limitStage ? docs.slice(0, limitStage.$limit) : docs,
                tracker
              );
            },
            async countDocuments(_filter: unknown, countOpts?: { skip?: number; limit?: number }) {
              const s = countOpts?.skip ?? 0;
              const l = countOpts?.limit;
              const sliced = l !== undefined ? docs.slice(s, s + l) : docs.slice(s);
              return sliced.length;
            },
            async estimatedDocumentCount() {
              return docs.length;
            },
            async distinct() {
              return ["Ana", "Luis"];
            },
            async indexes() {
              return [{ v: 2, key: { _id: 1 }, name: "_id_" }];
            },
            async insertOne(doc: unknown) {
              tracker.inserted = [...(tracker.inserted ?? []), doc];
              return { acknowledged: true, insertedId: new BSON.ObjectId("650000000000000000000099") };
            },
            async insertMany(list: unknown[]) {
              return { acknowledged: true, insertedCount: list.length };
            },
            async updateOne() {
              return { acknowledged: true, modifiedCount: 1 };
            },
            async updateMany() {
              return { acknowledged: true, modifiedCount: 2 };
            },
            async replaceOne() {
              return { acknowledged: true, modifiedCount: 1 };
            },
            async deleteOne() {
              return { acknowledged: true, deletedCount: 1 };
            },
            async deleteMany() {
              return { acknowledged: true, deletedCount: 2 };
            },
            async findOneAndUpdate() {
              return docs[0];
            },
            async findOneAndDelete() {
              return docs[0];
            },
            async findOneAndReplace() {
              return docs[0];
            },
            async bulkWrite() {
              return { ok: 1 };
            },
            async createIndex() {
              return "idx_1";
            },
            async createIndexes() {
              return ["idx_1"];
            },
            async dropIndex() {
              return { ok: 1 };
            },
            async dropIndexes() {
              return { ok: 1 };
            },
            async drop() {
              return true;
            },
            async rename() {
              return true;
            },
          };
        },
      };
    },
  };

  return fakeClient as unknown as MongoClient;
}

test("serializarValorShell convierte tipos BSON, VM-realm y referencias circulares", () => {
  const vmVals = vm.runInNewContext(`({
    date: new Date("2026-01-02T03:04:05.000Z"),
    regex: /abc/gi,
    map: new Map([["a", 1], ["b", 2]]),
    set: new Set(["x", "y"]),
    err: new Error("boom"),
  })`);

  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;

  const out = serializarValorShell({
    oid: new BSON.ObjectId("650000000000000000000001"),
    dec: BSON.Decimal128.fromString("12.34"),
    lng: BSON.Long.fromNumber(42),
    int: new BSON.Int32(7),
    uuid: new BSON.UUID("00112233-4455-6677-8899-aabbccddeeff"),
    bin: new BSON.Binary(Buffer.from("hi"), 0),
    ts: new BSON.Timestamp({ t: 10, i: 1 }),
    big: BigInt("9007199254740993"),
    undef: undefined,
    inf: Infinity,
    vmVals,
    circular,
  }) as Record<string, unknown>;

  assert.deepEqual(out.oid, { $oid: "650000000000000000000001" });
  assert.deepEqual(out.dec, { $numberDecimal: "12.34" });
  assert.equal(out.lng, 42);
  assert.equal(out.int, 7);
  assert.deepEqual(out.bin, { $binary: { base64: "aGk=", subType: "00" } });
  assert.deepEqual(out.ts, { $timestamp: { t: 10, i: 1 } });
  assert.equal(out.big, "9007199254740993");
  assert.equal("undef" in out, false);
  assert.equal(out.inf, "Infinity");

  const vmOut = out.vmVals as Record<string, unknown>;
  assert.deepEqual(vmOut.date, { $date: "2026-01-02T03:04:05.000Z" });
  assert.deepEqual(vmOut.regex, { $regularExpression: { pattern: "abc", options: "gi" } });
  assert.deepEqual(vmOut.map, { a: 1, b: 2 });
  assert.deepEqual(vmOut.set, ["x", "y"]);
  assert.deepEqual(vmOut.err, { name: "Error", message: "boom" });

  assert.deepEqual(out.circular, { ok: true, self: "[Circular]" });
  // Must survive structuredClone without throwing
  assert.doesNotThrow(() => structuredClone(out));
});

test("sandbox no expone process, require, fs ni child_process", async () => {
  const res = await ejecutarMongoShell({
    cliente: createMockClient(),
    database: "app",
    readOnly: true,
    script: `({
      proc: typeof process,
      req: typeof require,
      globProc: typeof globalThis.process,
    })`,
  });

  assert.equal(res.tipo, "valor");
  assert.deepEqual(res.valor, {
    proc: "undefined",
    req: "undefined",
    globProc: "undefined",
  });
});

test("constructores BSON funcionan con y sin new", async () => {
  const res = await ejecutarMongoShell({
    cliente: createMockClient(),
    database: "app",
    readOnly: true,
    script: `({
      o1: ObjectId("650000000000000000000001"),
      o2: new ObjectId("650000000000000000000002"),
      valid: ObjectId.isValid("650000000000000000000001"),
      d1: ISODate("2026-01-01T00:00:00.000Z"),
      d2: new ISODate("2026-01-01T00:00:00.000Z"),
      ni: NumberInt("9"),
      nl: NumberLong(12),
      nd: NumberDecimal("3.14"),
      u: new UUID("00112233-4455-6677-8899-aabbccddeeff"),
      b: BinData(0, "aGk="),
      t: Timestamp(1, 2),
    })`,
  });

  const val = res.valor as Record<string, unknown>;
  assert.deepEqual(val.o1, { $oid: "650000000000000000000001" });
  assert.deepEqual(val.o2, { $oid: "650000000000000000000002" });
  assert.equal(val.valid, true);
  assert.deepEqual(val.d1, { $date: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual(val.d2, { $date: "2026-01-01T00:00:00.000Z" });
  assert.equal(val.ni, 9);
  assert.equal(val.nl, 12);
  assert.deepEqual(val.nd, { $numberDecimal: "3.14" });
  assert.deepEqual(val.b, { $binary: { base64: "aGk=", subType: "00" } });
  assert.deepEqual(val.t, { $timestamp: { t: 1, i: 2 } });
});

test("soporta show dbs, use <db>, show collections y print/console logs", async () => {
  const client = createMockClient();

  const dbs = await ejecutarMongoShell({
    cliente: client,
    database: "app",
    readOnly: true,
    script: "show dbs",
  });
  assert.equal(dbs.tipo, "valor");
  assert.equal((dbs.valor as { name: string }[]).length, 3);

  const cols = await ejecutarMongoShell({
    cliente: client,
    database: "app",
    readOnly: true,
    script: [
      "use other",
      'print("cambiado a", db.getName())',
      "show collections",
    ].join("\n"),
  });
  assert.equal(cols.baseActiva, "other");
  assert.deepEqual(cols.logs, ["cambiado a other"]);
  assert.deepEqual(cols.valor, ["logs"]);
});

test("cursor final aplica tope de 100 documentos con truncado=true y trackea coleccion", async () => {
  const manyDocs = Array.from({ length: 120 }, (_, i) => ({ _id: i + 1, n: i }));
  const res = await ejecutarMongoShell({
    cliente: createMockClient({ docs: manyDocs }),
    database: "app",
    readOnly: true,
    script: "db.users.find({})",
  });

  assert.equal(res.tipo, "documentos");
  assert.equal(res.coleccion, "users");
  assert.equal(res.truncado, true);
  assert.equal(res.limiteAplicado, 100);
  assert.equal((res.valor as unknown[]).length, 100);
});

test("readOnly bloquea escrituras, aggregate $out/$merge y runCommand peligrosos", async () => {
  const client = createMockClient();

  await assert.rejects(
    () =>
      ejecutarMongoShell({
        cliente: client,
        database: "app",
        readOnly: true,
        script: 'db.users.insertOne({ name: "Eva" })',
      }),
    /solo lectura/
  );

  await assert.rejects(
    () =>
      ejecutarMongoShell({
        cliente: client,
        database: "app",
        readOnly: true,
        script: 'db.users.aggregate([{ $out: "evil" }])',
      }),
    /solo lectura/
  );

  await assert.rejects(
    () =>
      ejecutarMongoShell({
        cliente: client,
        database: "app",
        readOnly: true,
        script: 'db.runCommand({ dropDatabase: 1 })',
      }),
    /solo lectura/
  );

  await assert.rejects(
    () =>
      ejecutarMongoShell({
        cliente: client,
        database: "app",
        readOnly: true,
        script: "db.dropDatabase()",
      }),
    /solo lectura/
  );

  // Read-only runCommand allowed
  const ping = await ejecutarMongoShell({
    cliente: client,
    database: "app",
    readOnly: true,
    script: "db.runCommand({ ping: 1 })",
  });
  assert.deepEqual(ping.valor, { ok: 1, cmd: { ping: 1 } });
});

test("perfil de escritura permite insertOne y devuelve resultado", async () => {
  const tracker: { inserted?: unknown[] } = {};
  const res = await ejecutarMongoShell({
    cliente: createMockClient({ tracker }),
    database: "app",
    readOnly: false,
    script: 'db.users.insertOne({ name: "Eva" })',
  });

  assert.equal(res.tipo, "valor");
  assert.equal(tracker.inserted?.length, 1);
  assert.deepEqual((res.valor as Record<string, unknown>).acknowledged, true);
});

test("devuelve tipo vacio cuando no hay expresión de retorno", async () => {
  const res = await ejecutarMongoShell({
    cliente: createMockClient(),
    database: "app",
    readOnly: true,
    script: 'const total = db.users.countDocuments({});\nprint("total=" + total);',
  });

  assert.equal(res.tipo, "vacio");
  assert.equal(res.valor, null);
  assert.deepEqual(res.logs, ["total=2"]);
});

test("aplica timeout en bucles infinitos", async () => {
  await assert.rejects(
    () =>
      ejecutarMongoShell({
        cliente: createMockClient(),
        database: "app",
        readOnly: true,
        script: "while (true) {}",
        timeoutMs: 80,
      }),
    /timed out|tiempo máximo/i
  );
});

test("kernel persistente mantiene variables, use <db>, executionCount y se reinicia", async () => {
  const client = createMockClient();
  const kernelId = "test-kernel-1";
  reiniciarKernelMongoShell(kernelId);

  try {
    const r1 = await ejecutarMongoShell({
      cliente: client,
      database: "app",
      readOnly: true,
      kernelId,
      script: [
        "use other",
        "const factor = 3;",
        "let { label } = { label: 'logs' };",
        "function mult(v) { return v * factor; }",
        'print("cell1");',
        "db.logs.countDocuments({})",
      ].join("\n"),
    });
    assert.equal(r1.executionCount, 1);
    assert.equal(r1.baseActiva, "other");
    assert.deepEqual(r1.logs, ["cell1"]);
    assert.ok(r1.variables?.includes("factor"));
    assert.ok(r1.variables?.includes("label"));
    assert.ok(r1.variables?.includes("mult"));

    const r2 = await ejecutarMongoShell({
      cliente: client,
      database: "app",
      readOnly: true,
      kernelId,
      script: [
        "const cols = showCollectionsFallback ?? (db.getCollectionNames());",
        "const msg = `${label}:${mult(4)}`;",
        "print(msg);",
        "({ base: db.getName(), msg })",
      ]
        .slice(1)
        .join("\n"),
    });
    assert.equal(r2.executionCount, 2);
    assert.equal(r2.baseActiva, "other");
    assert.deepEqual(r2.logs, ["logs:12"]);
    assert.deepEqual(r2.valor, { base: "other", msg: "logs:12" });

    const r3 = await ejecutarMongoShell({
      cliente: client,
      database: "app",
      readOnly: true,
      kernelId,
      script: "show collections",
    });
    assert.equal(r3.executionCount, 3);
    assert.deepEqual(r3.valor, ["logs"]);

    reiniciarKernelMongoShell(kernelId);

    const r4 = await ejecutarMongoShell({
      cliente: client,
      database: "app",
      readOnly: true,
      kernelId,
      script: "({ base: db.getName(), hasFactor: typeof factor })",
    });
    assert.equal(r4.executionCount, 1);
    assert.equal(r4.baseActiva, "app");
    assert.deepEqual(r4.valor, { base: "app", hasFactor: "undefined" });
    assert.deepEqual(r4.variables, []);
  } finally {
    reiniciarKernelMongoShell(kernelId);
  }
});

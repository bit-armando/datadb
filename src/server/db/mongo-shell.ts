import vm from "node:vm";
import {
  BSON,
  type AggregateOptions,
  type Collection,
  type CommandOperationOptions,
  type Db,
  type Document,
  type ExplainVerbosityLike,
  type FindCursor,
  type AggregationCursor,
  type FindOptions,
  type MongoClient,
} from "mongodb";
import type { MongoShellResult } from "@/shared/mongo-view";
import { transformarScriptMongoShell } from "./mongo-shell-transform";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TIME_MS = 30_000;
const DEFAULT_FINAL_LIMIT = 100;
const MAX_SHELL_LIMIT = 5000;
const MAX_LOG_LINES = 500;

const READ_ONLY_COMMANDS = new Set([
  "ping",
  "hello",
  "isMaster",
  "ismaster",
  "buildInfo",
  "serverStatus",
  "dbStats",
  "collStats",
  "listCollections",
  "listDatabases",
  "listIndexes",
  "listCommands",
  "count",
  "distinct",
  "find",
  "aggregate",
  "explain",
  "whatsmyuri",
  "connectionStatus",
  "hostInfo",
]);

const DB_RESERVED_PROPS = new Set([
  "then",
  "toJSON",
  "valueOf",
  "inspect",
  "constructor",
  "prototype",
  "__proto__",
  "toString",
]);

function readOnlyError(metodo: string): Error {
  return new Error(`Este perfil es de solo lectura: no se puede ejecutar ${metodo}.`);
}

function esObjetoPlanoOBson(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function contieneStageEscritura(pipeline: unknown[]): boolean {
  for (const stage of pipeline) {
    if (!esObjetoPlanoOBson(stage)) continue;
    if ("$out" in stage || "$merge" in stage) return true;
    const facet = stage.$facet;
    if (esObjetoPlanoOBson(facet)) {
      for (const sub of Object.values(facet)) {
        if (Array.isArray(sub) && contieneStageEscritura(sub)) return true;
      }
    }
    const unionWith = stage.$unionWith;
    if (esObjetoPlanoOBson(unionWith) && Array.isArray(unionWith.pipeline)) {
      if (contieneStageEscritura(unionWith.pipeline)) return true;
    }
  }
  return false;
}

/**
 * Converts any JS / VM-realm / BSON value into an IPC-safe relaxed EJSON structure.
 * Handles `Date`, `RegExp`, `Map`, `Set` across `node:vm` realms, `undefined`, `BigInt`,
 * non-finite numbers, typed arrays/buffers, BSON wrappers, and circular references.
 */
export function serializarValorShell(valor: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (valor === undefined || valor === null) return null;
  if (typeof valor === "boolean" || typeof valor === "string") return valor;
  if (typeof valor === "number") return Number.isFinite(valor) ? valor : String(valor);
  if (typeof valor === "bigint") return valor.toString();
  if (typeof valor === "symbol" || typeof valor === "function") return String(valor);

  const obj = valor as object;
  if (seen.has(obj)) return "[Circular]";

  // BSON values (ObjectId, Decimal128, Long, Int32, Double, UUID, Binary, Timestamp, BSONRegExp)
  const bsonType = (valor as { _bsontype?: unknown })._bsontype;
  if (typeof bsonType === "string") {
    try {
      const parsed = JSON.parse(BSON.EJSON.stringify({ v: valor }, { relaxed: true })) as { v: unknown };
      return parsed.v;
    } catch {
      return String(valor);
    }
  }

  // Cross-realm tag check (VM objects fail `instanceof` against host globals)
  const tag = Object.prototype.toString.call(valor);
  if (tag === "[object Date]" || valor instanceof Date) {
    const d = valor as Date;
    return Number.isNaN(d.getTime()) ? "Invalid Date" : { $date: d.toISOString() };
  }
  if (tag === "[object RegExp]" || valor instanceof RegExp) {
    const r = valor as RegExp;
    return { $regularExpression: { pattern: r.source, options: r.flags } };
  }
  if (tag === "[object Error]" || valor instanceof Error) {
    const e = valor as Error;
    return { name: e.name, message: e.message };
  }
  if (Buffer.isBuffer(valor) || ArrayBuffer.isView(valor)) {
    const buf = Buffer.from(valor as Uint8Array);
    return { $binary: { base64: buf.toString("base64"), subType: "00" } };
  }

  seen.add(obj);
  try {
    if (Array.isArray(valor)) {
      return valor.map((item) => (item === undefined ? null : serializarValorShell(item, seen)));
    }
    if (tag === "[object Set]") {
      const items: unknown[] = [];
      for (const item of valor as Set<unknown>) {
        items.push(item === undefined ? null : serializarValorShell(item, seen));
      }
      return items;
    }
    if (tag === "[object Map]") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of valor as Map<unknown, unknown>) {
        if (v !== undefined && typeof v !== "function") {
          out[String(k)] = serializarValorShell(v, seen);
        }
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(valor as Record<string, unknown>)) {
      if (v === undefined || typeof v === "function") continue;
      out[k] = serializarValorShell(v, seen);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg === null || arg === undefined || typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
    return String(arg);
  }
  try {
    return JSON.stringify(serializarValorShell(arg));
  } catch {
    return String(arg);
  }
}

function normalizeSortSpec(spec: unknown): Record<string, 1 | -1> | undefined {
  if (!esObjetoPlanoOBson(spec)) return undefined;
  const out: Record<string, 1 | -1> = {};
  for (const [k, v] of Object.entries(spec)) {
    out[k] = Number(v) === -1 ? -1 : 1;
  }
  return out;
}

class ShellCursor {
  private readonly col: Collection<Document>;
  private readonly coleccion: string;
  private readonly mode: "find" | "aggregate";
  private readonly filter: Document;
  private readonly pipeline: Document[];
  private readonly baseFindOpts: FindOptions;
  private readonly baseAggOpts: AggregateOptions;
  private readonly onCursorUsed: (coleccion: string, resultArray?: Document[]) => void;
  private readonly trackOpenCursor: (c: FindCursor<Document> | AggregationCursor<Document>) => void;

  private sortSpec?: Record<string, 1 | -1>;
  private explicitLimit?: number;
  private skipVal?: number;
  private projectionSpec?: Document;
  private batchSizeVal?: number;
  private hintVal?: string | Document;
  private collationVal?: FindOptions["collation"];
  private maxTimeMSVal = DEFAULT_MAX_TIME_MS;
  private commentVal?: string;
  private allowDiskUseVal?: boolean;
  private activeCursor: FindCursor<Document> | AggregationCursor<Document> | null = null;

  constructor(params: {
    col: Collection<Document>;
    coleccion: string;
    mode: "find" | "aggregate";
    filter?: Document;
    projection?: Document;
    pipeline?: Document[];
    aggOpts?: AggregateOptions;
    onCursorUsed: (coleccion: string, resultArray?: Document[]) => void;
    trackOpenCursor: (c: FindCursor<Document> | AggregationCursor<Document>) => void;
  }) {
    this.col = params.col;
    this.coleccion = params.coleccion;
    this.mode = params.mode;
    this.filter = params.filter ?? {};
    this.projectionSpec = params.projection;
    this.pipeline = params.pipeline ?? [];
    this.baseFindOpts = {};
    this.baseAggOpts = params.aggOpts ?? {};
    this.onCursorUsed = params.onCursorUsed;
    this.trackOpenCursor = params.trackOpenCursor;
  }

  sort(spec: Record<string, 1 | -1>): this {
    this.sortSpec = normalizeSortSpec(spec);
    return this;
  }

  limit(n: number): this {
    const parsed = Math.floor(Number(n));
    if (Number.isFinite(parsed) && parsed >= 0) {
      this.explicitLimit = parsed;
    }
    return this;
  }

  skip(n: number): this {
    const parsed = Math.floor(Number(n));
    if (Number.isFinite(parsed) && parsed >= 0) {
      this.skipVal = parsed;
    }
    return this;
  }

  project(spec: Document): this {
    this.projectionSpec = spec;
    return this;
  }

  projection(spec: Document): this {
    this.projectionSpec = spec;
    return this;
  }

  batchSize(n: number): this {
    const parsed = Math.floor(Number(n));
    if (Number.isFinite(parsed) && parsed > 0) {
      this.batchSizeVal = parsed;
    }
    return this;
  }

  hint(spec: string | Document): this {
    this.hintVal = spec;
    return this;
  }

  collation(spec: FindOptions["collation"]): this {
    this.collationVal = spec;
    return this;
  }

  maxTimeMS(n: number): this {
    const parsed = Math.floor(Number(n));
    if (Number.isFinite(parsed) && parsed > 0) {
      this.maxTimeMSVal = parsed;
    }
    return this;
  }

  comment(text: string): this {
    this.commentVal = String(text);
    return this;
  }

  allowDiskUse(flag = true): this {
    this.allowDiskUseVal = Boolean(flag);
    return this;
  }

  pretty(): this {
    return this;
  }

  private buildDriverCursor(capLimit?: number): FindCursor<Document> | AggregationCursor<Document> {
    if (this.mode === "find") {
      const opts: FindOptions = {
        ...this.baseFindOpts,
        maxTimeMS: this.maxTimeMSVal,
        ...(this.projectionSpec ? { projection: this.projectionSpec } : {}),
        ...(this.sortSpec ? { sort: this.sortSpec } : {}),
        ...(this.skipVal !== undefined ? { skip: this.skipVal } : {}),
        ...(capLimit !== undefined ? { limit: capLimit } : {}),
        ...(this.batchSizeVal !== undefined ? { batchSize: this.batchSizeVal } : {}),
        ...(this.hintVal !== undefined ? { hint: this.hintVal } : {}),
        ...(this.collationVal !== undefined ? { collation: this.collationVal } : {}),
        ...(this.commentVal !== undefined ? { comment: this.commentVal } : {}),
        ...(this.allowDiskUseVal !== undefined ? { allowDiskUse: this.allowDiskUseVal } : {}),
      };
      return this.col.find(this.filter, opts);
    }

    const stages: Document[] = [...this.pipeline];
    if (this.sortSpec) stages.push({ $sort: this.sortSpec });
    if (this.skipVal !== undefined && this.skipVal > 0) stages.push({ $skip: this.skipVal });
    if (capLimit !== undefined) stages.push({ $limit: capLimit });
    if (this.projectionSpec) stages.push({ $project: this.projectionSpec });

    const aggOpts: AggregateOptions = {
      ...this.baseAggOpts,
      maxTimeMS: this.maxTimeMSVal,
      ...(this.batchSizeVal !== undefined ? { batchSize: this.batchSizeVal } : {}),
      ...(this.hintVal !== undefined ? { hint: this.hintVal } : {}),
      ...(this.collationVal !== undefined ? { collation: this.collationVal } : {}),
      ...(this.commentVal !== undefined ? { comment: this.commentVal } : {}),
      ...(this.allowDiskUseVal !== undefined ? { allowDiskUse: this.allowDiskUseVal } : {}),
    };
    return this.col.aggregate(stages, aggOpts);
  }

  private ensureActiveCursor(): FindCursor<Document> | AggregationCursor<Document> {
    if (!this.activeCursor) {
      const cap =
        this.explicitLimit !== undefined && this.explicitLimit > 0
          ? Math.min(this.explicitLimit, MAX_SHELL_LIMIT)
          : MAX_SHELL_LIMIT;
      this.activeCursor = this.buildDriverCursor(cap);
      this.trackOpenCursor(this.activeCursor);
    }
    return this.activeCursor;
  }

  async toArray(): Promise<Document[]> {
    const cap =
      this.explicitLimit !== undefined && this.explicitLimit > 0
        ? Math.min(this.explicitLimit, MAX_SHELL_LIMIT)
        : MAX_SHELL_LIMIT;
    const cursor = this.buildDriverCursor(cap);
    try {
      const docs = await cursor.toArray();
      this.onCursorUsed(this.coleccion, docs);
      return docs;
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async forEach(fn: (doc: Document, index: number) => unknown): Promise<void> {
    if (typeof fn !== "function") throw new Error("forEach requiere una función callback.");
    const docs = await this.toArray();
    for (let i = 0; i < docs.length; i++) {
      await fn(docs[i], i);
    }
  }

  async map<T>(fn: (doc: Document, index: number) => T | Promise<T>): Promise<T[]> {
    if (typeof fn !== "function") throw new Error("map requiere una función callback.");
    const docs = await this.toArray();
    const out: T[] = [];
    for (let i = 0; i < docs.length; i++) {
      out.push(await fn(docs[i], i));
    }
    return out;
  }

  async next(): Promise<Document | null> {
    this.onCursorUsed(this.coleccion);
    return this.ensureActiveCursor().next();
  }

  async hasNext(): Promise<boolean> {
    this.onCursorUsed(this.coleccion);
    return this.ensureActiveCursor().hasNext();
  }

  async size(): Promise<number> {
    if (this.mode === "find") {
      return this.col.countDocuments(this.filter, {
        maxTimeMS: this.maxTimeMSVal,
        ...(this.skipVal !== undefined ? { skip: this.skipVal } : {}),
        ...(this.explicitLimit !== undefined && this.explicitLimit > 0 ? { limit: this.explicitLimit } : {}),
      });
    }
    const stages: Document[] = [...this.pipeline];
    if (this.skipVal !== undefined && this.skipVal > 0) stages.push({ $skip: this.skipVal });
    if (this.explicitLimit !== undefined && this.explicitLimit > 0) stages.push({ $limit: this.explicitLimit });
    stages.push({ $count: "__total" });
    const res = await this.col.aggregate<{ __total: number }>(stages, { maxTimeMS: this.maxTimeMSVal }).toArray();
    return res[0]?.__total ?? 0;
  }

  async count(applySkipLimit = false): Promise<number> {
    if (applySkipLimit) return this.size();
    if (this.mode === "find") {
      return this.col.countDocuments(this.filter, { maxTimeMS: this.maxTimeMSVal });
    }
    const res = await this.col
      .aggregate<{ __total: number }>([...this.pipeline, { $count: "__total" }], { maxTimeMS: this.maxTimeMSVal })
      .toArray();
    return res[0]?.__total ?? 0;
  }

  async itcount(): Promise<number> {
    const docs = await this.toArray();
    return docs.length;
  }

  async explain(verbosity?: ExplainVerbosityLike): Promise<Document> {
    const cursor = this.buildDriverCursor(
      this.explicitLimit !== undefined && this.explicitLimit > 0
        ? Math.min(this.explicitLimit, MAX_SHELL_LIMIT)
        : undefined
    );
    try {
      return verbosity !== undefined ? await cursor.explain(verbosity) : await cursor.explain();
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async _ejecutarFinal(): Promise<{
    docs: Document[];
    truncado: boolean;
    limiteAplicado?: number;
    coleccion: string;
  }> {
    this.onCursorUsed(this.coleccion);
    const hasExplicitLimit = this.explicitLimit !== undefined && this.explicitLimit > 0;

    if (!hasExplicitLimit) {
      const cursor = this.buildDriverCursor(DEFAULT_FINAL_LIMIT + 1);
      try {
        const fetched = await cursor.toArray();
        if (fetched.length > DEFAULT_FINAL_LIMIT) {
          return {
            docs: fetched.slice(0, DEFAULT_FINAL_LIMIT),
            truncado: true,
            limiteAplicado: DEFAULT_FINAL_LIMIT,
            coleccion: this.coleccion,
          };
        }
        return { docs: fetched, truncado: false, coleccion: this.coleccion };
      } finally {
        await cursor.close().catch(() => undefined);
      }
    }

    const requested = this.explicitLimit!;
    const capped = Math.min(requested, MAX_SHELL_LIMIT);
    const probeMore = requested > MAX_SHELL_LIMIT;
    const cursor = this.buildDriverCursor(probeMore ? capped + 1 : capped);
    try {
      const fetched = await cursor.toArray();
      if (probeMore && fetched.length > capped) {
        return {
          docs: fetched.slice(0, capped),
          truncado: true,
          limiteAplicado: capped,
          coleccion: this.coleccion,
        };
      }
      return {
        docs: fetched,
        truncado: false,
        limiteAplicado: capped,
        coleccion: this.coleccion,
      };
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }
}

export interface EjecutarMongoShellParams {
  cliente: MongoClient;
  database: string;
  readOnly: boolean;
  script: string;
  timeoutMs?: number;
  kernelId?: string;
}

interface MongoShellKernel {
  context: vm.Context;
  sandbox: Record<string, unknown>;
  builtinKeys: Set<string>;
  executionCount: number;
  database: string;
  basePorDefecto: string;
  clienteRef: MongoClient;
  readOnly: boolean;
  cursorResultCollections: WeakMap<object, string>;
  openCursors: Set<FindCursor<Document> | AggregationCursor<Document>>;
  activeLogs: string[];
}

const kernels = new Map<string, MongoShellKernel>();

/** Resets and disposes a persistent Mongo Shell kernel (variables, active DB, execution count). */
export function reiniciarKernelMongoShell(kernelId: string): void {
  const kernel = kernels.get(kernelId);
  if (!kernel) return;
  for (const c of kernel.openCursors) {
    void c.close().catch(() => undefined);
  }
  kernel.openCursors.clear();
  kernels.delete(kernelId);
}

// Regular `function` declarations so BOTH `ObjectId(...)` and `new ObjectId(...)` work.
function ShellObjectId(id?: string | number | Uint8Array | BSON.ObjectId) {
  return id === undefined ? new BSON.ObjectId() : new BSON.ObjectId(id);
}
ShellObjectId.isValid = BSON.ObjectId.isValid.bind(BSON.ObjectId);
ShellObjectId.createFromTime = BSON.ObjectId.createFromTime.bind(BSON.ObjectId);
ShellObjectId.createFromHexString = BSON.ObjectId.createFromHexString.bind(BSON.ObjectId);

function ShellISODate(value?: string | number | Date) {
  return value === undefined ? new Date() : new Date(value);
}

function ShellNumberInt(value?: string | number) {
  if (typeof value === "string") return new BSON.Int32(Number.parseInt(value, 10));
  return new BSON.Int32(Number(value ?? 0));
}

function ShellNumberLong(value?: string | number | bigint) {
  if (typeof value === "string") return BSON.Long.fromString(value);
  if (typeof value === "bigint") return BSON.Long.fromBigInt(value);
  return BSON.Long.fromNumber(Number(value ?? 0));
}

function ShellNumberDecimal(value?: string | number) {
  return BSON.Decimal128.fromString(String(value ?? "0"));
}

function ShellUUID(value?: string | Uint8Array | BSON.UUID) {
  return value === undefined ? new BSON.UUID() : new BSON.UUID(value);
}

function ShellBinData(subtype: number, base64: string) {
  return new BSON.Binary(Buffer.from(String(base64 ?? ""), "base64"), subtype);
}

function ShellTimestamp(t?: number | { t: number; i: number }, i?: number) {
  if (t && typeof t === "object") {
    return new BSON.Timestamp(t);
  }
  return new BSON.Timestamp({ t: Number(t ?? 0), i: Number(i ?? 0) });
}

function assertCommandReadOnlyForKernel(kernel: MongoShellKernel, cmd: unknown): void {
  if (!kernel.readOnly) return;
  if (!esObjetoPlanoOBson(cmd)) {
    throw readOnlyError("runCommand");
  }
  const cmdName = Object.keys(cmd)[0] ?? "";
  if (!READ_ONLY_COMMANDS.has(cmdName)) {
    throw new Error(`Este perfil es de solo lectura: no se puede ejecutar el comando "${cmdName}".`);
  }
}

function createShellCollectionForKernel(kernel: MongoShellKernel, nativeDb: Db, name: string) {
  const col = nativeDb.collection(name);
  const guardWrite = (method: string) => {
    if (kernel.readOnly) throw readOnlyError(method);
  };
  const onCursorUsed = (c: string, arr?: Document[]) => {
    if (arr) kernel.cursorResultCollections.set(arr, c);
  };
  const trackOpenCursor = (c: FindCursor<Document> | AggregationCursor<Document>) => {
    kernel.openCursors.add(c);
  };

  return {
    find(filter: Document = {}, projection?: Document) {
      return new ShellCursor({
        col,
        coleccion: name,
        mode: "find",
        filter,
        projection,
        onCursorUsed,
        trackOpenCursor,
      });
    },

    async findOne(filter: Document = {}, options?: FindOptions) {
      return col.findOne(filter, { maxTimeMS: DEFAULT_MAX_TIME_MS, ...(options ?? {}) });
    },

    aggregate(pipeline: Document[] = [], options?: AggregateOptions) {
      if (!Array.isArray(pipeline)) {
        throw new Error("aggregate requiere un array de etapas (pipeline).");
      }
      if (kernel.readOnly && contieneStageEscritura(pipeline)) {
        throw readOnlyError("aggregate con $out o $merge");
      }
      return new ShellCursor({
        col,
        coleccion: name,
        mode: "aggregate",
        pipeline,
        aggOpts: options,
        onCursorUsed,
        trackOpenCursor,
      });
    },

    async countDocuments(filter: Document = {}, options?: CommandOperationOptions) {
      return col.countDocuments(filter, { maxTimeMS: DEFAULT_MAX_TIME_MS, ...(options ?? {}) });
    },

    async estimatedDocumentCount(options?: CommandOperationOptions) {
      return col.estimatedDocumentCount({ maxTimeMS: DEFAULT_MAX_TIME_MS, ...(options ?? {}) });
    },

    async count(filter: Document = {}, options?: CommandOperationOptions) {
      return col.countDocuments(filter, { maxTimeMS: DEFAULT_MAX_TIME_MS, ...(options ?? {}) });
    },

    async distinct(field: string, filter: Document = {}, options?: CommandOperationOptions) {
      return col.distinct(field, filter, { maxTimeMS: DEFAULT_MAX_TIME_MS, ...(options ?? {}) });
    },

    async getIndexes() {
      return col.indexes();
    },

    async stats() {
      return nativeDb.command({ collStats: name });
    },

    async insertOne(doc: Document, options?: CommandOperationOptions) {
      guardWrite("insertOne");
      return col.insertOne(doc, options);
    },

    async insertMany(docs: Document[], options?: CommandOperationOptions) {
      guardWrite("insertMany");
      return col.insertMany(docs, options);
    },

    async updateOne(filter: Document, update: Document, options?: CommandOperationOptions) {
      guardWrite("updateOne");
      return col.updateOne(filter, update, options);
    },

    async updateMany(filter: Document, update: Document, options?: CommandOperationOptions) {
      guardWrite("updateMany");
      return col.updateMany(filter, update, options);
    },

    async replaceOne(filter: Document, replacement: Document, options?: CommandOperationOptions) {
      guardWrite("replaceOne");
      return col.replaceOne(filter, replacement, options);
    },

    async deleteOne(filter: Document = {}, options?: CommandOperationOptions) {
      guardWrite("deleteOne");
      return col.deleteOne(filter, options);
    },

    async deleteMany(filter: Document = {}, options?: CommandOperationOptions) {
      guardWrite("deleteMany");
      return col.deleteMany(filter, options);
    },

    async findOneAndUpdate(filter: Document, update: Document, options?: CommandOperationOptions) {
      guardWrite("findOneAndUpdate");
      return col.findOneAndUpdate(filter, update, options ?? {});
    },

    async findOneAndDelete(filter: Document, options?: CommandOperationOptions) {
      guardWrite("findOneAndDelete");
      return col.findOneAndDelete(filter, options ?? {});
    },

    async findOneAndReplace(filter: Document, replacement: Document, options?: CommandOperationOptions) {
      guardWrite("findOneAndReplace");
      return col.findOneAndReplace(filter, replacement, options ?? {});
    },

    async bulkWrite(operations: Parameters<Collection<Document>["bulkWrite"]>[0], options?: CommandOperationOptions) {
      guardWrite("bulkWrite");
      return col.bulkWrite(operations, options);
    },

    async createIndex(indexSpec: Parameters<Collection<Document>["createIndex"]>[0], options?: CommandOperationOptions) {
      guardWrite("createIndex");
      return col.createIndex(indexSpec, options);
    },

    async createIndexes(indexSpecs: Parameters<Collection<Document>["createIndexes"]>[0], options?: CommandOperationOptions) {
      guardWrite("createIndexes");
      return col.createIndexes(indexSpecs, options);
    },

    async dropIndex(indexName: string, options?: CommandOperationOptions) {
      guardWrite("dropIndex");
      return col.dropIndex(indexName, options);
    },

    async dropIndexes(options?: CommandOperationOptions) {
      guardWrite("dropIndexes");
      return col.dropIndexes(options);
    },

    async drop(options?: CommandOperationOptions) {
      guardWrite("drop");
      return col.drop(options);
    },

    async renameCollection(newName: string, dropTarget = false) {
      guardWrite("renameCollection");
      return col.rename(newName, { dropTarget });
    },
  };
}

function createShellDbForKernel(kernel: MongoShellKernel, dbName: string): Record<string, unknown> {
  const nativeDb = kernel.clienteRef.db(dbName);
  const collectionCache = new Map<string, ReturnType<typeof createShellCollectionForKernel>>();

  const getOrCreateCollection = (colName: string) => {
    let c = collectionCache.get(colName);
    if (!c) {
      c = createShellCollectionForKernel(kernel, nativeDb, colName);
      collectionCache.set(colName, c);
    }
    return c;
  };

  const target: Record<string, unknown> = {
    getName(): string {
      return dbName;
    },
    getCollection(colName: string) {
      if (!colName || typeof colName !== "string") {
        throw new Error("getCollection requiere el nombre de la colección.");
      }
      return getOrCreateCollection(colName);
    },
    async getCollectionNames(): Promise<string[]> {
      const list = await nativeDb.listCollections({}, { nameOnly: true }).toArray();
      return list.map((c) => c.name).sort((a, b) => a.localeCompare(b));
    },
    async getCollectionInfos(filter: Document = {}) {
      return nativeDb.listCollections(filter).toArray();
    },
    getSiblingDB(otherName: string) {
      if (!otherName || typeof otherName !== "string") {
        throw new Error("getSiblingDB requiere el nombre de la base de datos.");
      }
      return createShellDbForKernel(kernel, otherName);
    },
    async stats() {
      return nativeDb.stats();
    },
    async runCommand(cmd: Document) {
      assertCommandReadOnlyForKernel(kernel, cmd);
      return nativeDb.command(cmd);
    },
    async adminCommand(cmd: Document) {
      assertCommandReadOnlyForKernel(kernel, cmd);
      return kernel.clienteRef.db("admin").command(cmd);
    },
    async listCommands() {
      return nativeDb.command({ listCommands: 1 });
    },
    async createCollection(colName: string, options?: Parameters<Db["createCollection"]>[1]) {
      if (kernel.readOnly) throw readOnlyError("createCollection");
      await nativeDb.createCollection(colName, options);
      return { ok: 1 };
    },
    async dropDatabase() {
      if (kernel.readOnly) throw readOnlyError("dropDatabase");
      return nativeDb.dropDatabase();
    },
  };

  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === "symbol") return Reflect.get(t, prop);
      if (Object.prototype.hasOwnProperty.call(t, prop)) {
        return Reflect.get(t, prop);
      }
      if (DB_RESERVED_PROPS.has(prop)) {
        return undefined;
      }
      return getOrCreateCollection(prop);
    },
  });
}

function createKernel(cliente: MongoClient, database: string, readOnly: boolean): MongoShellKernel {
  const initialDb = database || "admin";
  const sandbox: Record<string, unknown> = {};
  const kernel: MongoShellKernel = {
    context: undefined as unknown as vm.Context,
    sandbox,
    builtinKeys: new Set<string>(),
    executionCount: 0,
    database: initialDb,
    basePorDefecto: initialDb,
    clienteRef: cliente,
    readOnly,
    cursorResultCollections: new WeakMap<object, string>(),
    openCursors: new Set<FindCursor<Document> | AggregationCursor<Document>>(),
    activeLogs: [],
  };

  const appendLog = (...args: unknown[]): void => {
    const logs = kernel.activeLogs;
    if (logs.length >= MAX_LOG_LINES) {
      if (logs.length === MAX_LOG_LINES) {
        logs.push("[salida truncada a 500 líneas]");
      }
      return;
    }
    logs.push(args.map(formatLogArg).join(" "));
  };

  const __shell = {
    async showDbs() {
      const { databases } = await kernel.clienteRef.db("admin").admin().listDatabases();
      return databases
        .map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk, empty: d.empty }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async showCollections() {
      const currentDb = kernel.sandbox.db as { getCollectionNames?: () => Promise<string[]> } | undefined;
      if (currentDb && typeof currentDb.getCollectionNames === "function") {
        return currentDb.getCollectionNames();
      }
      const fallbackDb = createShellDbForKernel(kernel, kernel.database) as {
        getCollectionNames: () => Promise<string[]>;
      };
      return fallbackDb.getCollectionNames();
    },
    use(nextDb: string) {
      if (!nextDb || typeof nextDb !== "string") {
        throw new Error("use requiere el nombre de una base de datos.");
      }
      kernel.database = nextDb;
      const nextProxy = createShellDbForKernel(kernel, nextDb);
      kernel.sandbox.db = nextProxy;
      return nextProxy;
    },
  };

  Object.assign(sandbox, {
    db: createShellDbForKernel(kernel, initialDb),
    __shell,
    print: (...args: unknown[]) => {
      appendLog(...args);
    },
    printjson: (val: unknown) => {
      const logs = kernel.activeLogs;
      if (logs.length >= MAX_LOG_LINES) {
        if (logs.length === MAX_LOG_LINES) logs.push("[salida truncada a 500 líneas]");
        return;
      }
      try {
        logs.push(JSON.stringify(serializarValorShell(val), null, 2));
      } catch {
        logs.push(String(val));
      }
    },
    console: {
      log: (...args: unknown[]) => appendLog(...args),
      info: (...args: unknown[]) => appendLog(...args),
      warn: (...args: unknown[]) => appendLog(...args),
      error: (...args: unknown[]) => appendLog(...args),
    },
    ObjectId: ShellObjectId,
    ISODate: ShellISODate,
    NumberInt: ShellNumberInt,
    NumberLong: ShellNumberLong,
    NumberDecimal: ShellNumberDecimal,
    UUID: ShellUUID,
    BinData: ShellBinData,
    Timestamp: ShellTimestamp,
    EJSON: BSON.EJSON,
  });

  kernel.context = vm.createContext(sandbox);
  kernel.builtinKeys = new Set(Object.keys(sandbox));
  return kernel;
}

/**
 * Executes a Mongo Shell (JS) script in a `node:vm` sandbox backed by the active `MongoClient`,
 * enforcing `readOnly` profile restrictions, timeouts, and EJSON serialization. When `kernelId` is
 * provided, variables, `use <db>`, and execution count persist across calls.
 */
export async function ejecutarMongoShell(params: EjecutarMongoShellParams): Promise<MongoShellResult> {
  const { cliente, database, readOnly, script, timeoutMs = DEFAULT_TIMEOUT_MS, kernelId } = params;
  const inicio = Date.now();
  const nextDefaultDb = database || "admin";

  let kernel: MongoShellKernel;
  if (kernelId) {
    const existing = kernels.get(kernelId);
    if (existing) {
      kernel = existing;
      let refreshDb = false;
      if (kernel.clienteRef !== cliente || kernel.readOnly !== readOnly) {
        kernel.clienteRef = cliente;
        kernel.readOnly = readOnly;
        refreshDb = true;
      }
      if (kernel.basePorDefecto !== nextDefaultDb) {
        kernel.basePorDefecto = nextDefaultDb;
        kernel.database = nextDefaultDb;
        refreshDb = true;
      }
      if (refreshDb) {
        kernel.sandbox.db = createShellDbForKernel(kernel, kernel.database);
      }
    } else {
      kernel = createKernel(cliente, nextDefaultDb, readOnly);
      kernels.set(kernelId, kernel);
    }
  } else {
    kernel = createKernel(cliente, nextDefaultDb, readOnly);
  }

  kernel.activeLogs = [];
  kernel.executionCount += 1;
  const executionCount = kernel.executionCount;

  const transformed = transformarScriptMongoShell(script, {
    persistirVariables: Boolean(kernelId),
  });
  const vmScript = new vm.Script(transformed, { filename: "mongo-shell.js" });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const executionPromise = Promise.resolve(
      vmScript.runInContext(kernel.context, { timeout: timeoutMs }) as Promise<unknown>
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`El script superó el tiempo máximo de ejecución (${timeoutMs} ms).`));
      }, timeoutMs);
    });

    const rawResult = await Promise.race([executionPromise, timeoutPromise]);
    const logs = kernel.activeLogs;
    const variables = Object.keys(kernel.sandbox)
      .filter((k) => !kernel.builtinKeys.has(k) && !k.startsWith("__"))
      .sort((a, b) => a.localeCompare(b));

    if (rawResult instanceof ShellCursor) {
      const finalRes = await rawResult._ejecutarFinal();
      return {
        valor: serializarValorShell(finalRes.docs),
        tipo: "documentos",
        coleccion: finalRes.coleccion,
        ...(finalRes.truncado ? { truncado: true } : {}),
        ...(finalRes.limiteAplicado !== undefined ? { limiteAplicado: finalRes.limiteAplicado } : {}),
        baseActiva: kernel.database,
        logs,
        ms: Date.now() - inicio,
        executionCount,
        variables,
      };
    }

    if (rawResult === undefined) {
      return {
        valor: null,
        tipo: "vacio",
        baseActiva: kernel.database,
        logs,
        ms: Date.now() - inicio,
        executionCount,
        variables,
      };
    }

    const serialized = serializarValorShell(rawResult);
    const cursorCollection =
      typeof rawResult === "object" && rawResult !== null
        ? kernel.cursorResultCollections.get(rawResult as object)
        : undefined;
    const isDocsArray =
      cursorCollection !== undefined &&
      Array.isArray(serialized) &&
      serialized.every((item) => esObjetoPlanoOBson(item));

    return {
      valor: serialized,
      tipo: isDocsArray ? "documentos" : "valor",
      ...(isDocsArray ? { coleccion: cursorCollection } : {}),
      baseActiva: kernel.database,
      logs,
      ms: Date.now() - inicio,
      executionCount,
      variables,
    };
  } finally {
    if (timer) clearTimeout(timer);
    for (const c of kernel.openCursors) {
      await c.close().catch(() => undefined);
    }
    kernel.openCursors.clear();
  }
}

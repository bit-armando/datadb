import * as React from "react";
import { Group, Panel, Separator, useGroupRef } from "react-resizable-panels";
import { toast } from "sonner";
import { IjIcon } from "@/components/ij-icon";
import { SaveQueryDialog } from "@/components/saved-queries";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  getSchema,
  listDatabases,
  mongoCount,
  mongoFields,
  mongoFind,
  mongoInsert,
  mongoShell,
  mongoShellReset,
  updateSavedQuery as apiUpdateSavedQuery,
} from "@/lib/api";
import {
  aplicarCandidato,
  candidatosEn,
  contextoEn,
  type Candidato,
} from "@/lib/mongo-completion";
import { useAppDispatch, useAppState } from "@/hooks/use-app-state";
import { highlightMongoLines } from "@/lib/mongo-console-highlight";
import { serializarCeldasComoTexto } from "@/lib/mongo-notebook";
import { loadCachedSchema } from "@/lib/schema-cache";
import { wakeBinding } from "@/lib/console-wake";
import {
  runWithConsoleSession,
  switchDatabaseWithConsoleReconnect,
} from "@/lib/session-reconnect-client";
import type {
  ConsoleBinding,
  SavedMongoCell,
  SavedQuery,
  SavedQueryMode,
  SchemaNode,
  Session,
  SqlConsole,
} from "@/lib/types";
import type { MongoFindResult, MongoShellResult } from "@/shared/mongo-view";
import "@/components/own-editor/own-editor.css";

type ConsoleMode = "consulta" | "shell";

function HighlightedLines({ text }: { text: string }) {
  const lines = React.useMemo(() => text.split("\n"), [text]);
  const tokensByLine = React.useMemo(() => highlightMongoLines(lines), [lines]);

  return (
    <>
      {lines.map((line, i) => {
        const tokens = tokensByLine[i];
        const parts: React.ReactNode[] = [];
        let cursor = 0;

        for (let j = 0; j < tokens.length; j++) {
          const t = tokens[j];
          if (t.from > cursor) parts.push(line.slice(cursor, t.from));
          parts.push(
            <span key={j} className={t.cls}>
              {line.slice(t.from, t.to)}
            </span>
          );
          cursor = t.to;
        }
        if (cursor < line.length) parts.push(line.slice(cursor));

        return (
          <React.Fragment key={i}>
            {parts.length > 0 ? parts : line}
            {i < lines.length - 1 ? "\n" : line === "" ? "\u200b" : null}
          </React.Fragment>
        );
      })}
    </>
  );
}

type ConsoleOutput =
  | { kind: "docs"; coleccion: string; res: MongoFindResult; ms: number }
  | { kind: "count"; coleccion: string; total: number; ms: number }
  | { kind: "collections"; items: string[]; ms: number }
  | { kind: "inserted"; coleccion: string; id: string; ms: number }
  | { kind: "shell"; res: MongoShellResult }
  | { kind: "error"; message: string };

type ShellCellOutput =
  | { kind: "shell"; res: MongoShellResult }
  | { kind: "error"; message: string };

interface NotebookCell {
  id: string;
  code: string;
  running: boolean;
  executionCount: number | null;
  output: ShellCellOutput | null;
  collapsed: boolean;
}

function buildInitialCells(consoleState: SqlConsole): NotebookCell[] {
  if (consoleState.mongoCells && consoleState.mongoCells.length > 0) {
    return consoleState.mongoCells.map((c) => ({
      id: c.id,
      code: c.code,
      running: false,
      executionCount: null,
      output: null,
      collapsed: false,
    }));
  }
  const initialCode =
    consoleState.mongoMode === "shell" && consoleState.sql
      ? consoleState.sql
      : "show collections";
  return [
    {
      id: "cell-1",
      code: initialCode,
      running: false,
      executionCount: null,
      output: null,
      collapsed: false,
    },
  ];
}

function cellsMatchSaved(
  local: readonly NotebookCell[],
  incoming: readonly SavedMongoCell[] | undefined
): boolean {
  if (!incoming || local.length !== incoming.length) return false;
  return local.every((c, idx) => c.id === incoming[idx].id && c.code === incoming[idx].code);
}

function extraerBloqueBalanceado(texto: string, inicioParen: number): { contenido: string; fin: number } | null {
  if (texto[inicioParen] !== "(") return null;
  let profundidad = 0;
  let enComillas: '"' | "'" | null = null;
  let escapado = false;

  for (let i = inicioParen; i < texto.length; i++) {
    const ch = texto[i];
    if (escapado) {
      escapado = false;
      continue;
    }
    if (ch === "\\" && enComillas) {
      escapado = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && !enComillas) {
      enComillas = ch;
      continue;
    }
    if (ch === enComillas) {
      enComillas = null;
      continue;
    }
    if (enComillas) continue;
    if (ch === "(") profundidad++;
    else if (ch === ")") {
      profundidad--;
      if (profundidad === 0) {
        return { contenido: texto.slice(inicioParen + 1, i).trim(), fin: i };
      }
    }
  }
  return null;
}

function parseMongoCommand(raw: string):
  | { type: "showCollections" }
  | { type: "find"; coleccion: string; filtro: string; orden: string; limit: number }
  | { type: "count"; coleccion: string; filtro: string }
  | { type: "insertOne"; coleccion: string; documento: string }
  | { type: "unsupported"; reason: string } {
  const cmd = raw.trim().replace(/;+\s*$/, "");
  if (!cmd) return { type: "unsupported", reason: "Escribe un comando de MongoDB para ejecutar." };

  if (/^show\s+collections$/i.test(cmd) || /^db\.getCollectionNames\s*\(\s*\)$/i.test(cmd)) {
    return { type: "showCollections" };
  }

  let coleccion = "";
  let resto = "";

  const getCollMatch = /^db\.getCollection\(\s*["']([^"']+)["']\s*\)\.([\s\S]+)$/.exec(cmd);
  if (getCollMatch) {
    coleccion = getCollMatch[1];
    resto = getCollMatch[2].trim();
  } else {
    const dotMatch = /^db\.([A-Za-z0-9_$-]+)\.([\s\S]+)$/.exec(cmd);
    if (!dotMatch) {
      return {
        type: "unsupported",
        reason:
          "Formato no reconocido. Usa: db.coleccion.find({...}).sort({...}).limit(25), db.coleccion.countDocuments({...}), db.coleccion.insertOne({...}) o show collections.",
      };
    }
    coleccion = dotMatch[1];
    resto = dotMatch[2].trim();
  }

  const methodMatch = /^(find|countDocuments|count|insertOne)\s*\(/.exec(resto);
  if (!methodMatch) {
    return {
      type: "unsupported",
      reason: `Método no soportado en la consola actual. Disponibles: find, countDocuments, insertOne y show collections.`,
    };
  }

  const method = methodMatch[1];
  const openIdx = resto.indexOf("(", method.length);
  const args = extraerBloqueBalanceado(resto, openIdx);
  if (!args) {
    return { type: "unsupported", reason: "Paréntesis sin cerrar en el comando." };
  }

  const tail = resto.slice(args.fin + 1);

  if (method === "countDocuments" || method === "count") {
    return { type: "count", coleccion, filtro: args.contenido || "{}" };
  }

  if (method === "insertOne") {
    if (!args.contenido) {
      return { type: "unsupported", reason: 'insertOne requiere un documento JSON, ej: db.col.insertOne({ "nombre": "Ana" }).' };
    }
    return { type: "insertOne", coleccion, documento: args.contenido };
  }

  // find(...).sort(...).limit(...)
  let orden = "";
  let limit = 25;
  const sortMatch = /\.sort\s*\(/.exec(tail);
  if (sortMatch) {
    const sortArgs = extraerBloqueBalanceado(tail, sortMatch.index + sortMatch[0].length - 1);
    if (sortArgs) orden = sortArgs.contenido;
  }
  const limitMatch = /\.limit\s*\(\s*(\d+)\s*\)/.exec(tail);
  if (limitMatch) {
    const n = Number(limitMatch[1]);
    if (Number.isFinite(n) && n > 0) limit = Math.min(n, 500);
  }

  return {
    type: "find",
    coleccion,
    filtro: args.contenido || "{}",
    orden,
    limit,
  };
}

interface SugerenciaConsola {
  etiqueta: string;
  detalle: string;
  tipo: "coleccion" | "metodo" | "campo" | "operador";
  reemplazarDesde: number;
  reemplazarHasta: number;
  textoInsertar: string;
  offsetCursor?: number;
}

interface MethodSuggestionDef {
  nombre: string;
  insertar: string;
  offset: number;
  detalle: string;
}

const METODOS_COLECCION_CONSULTA: MethodSuggestionDef[] = [
  { nombre: "find", insertar: "find({})", offset: 6, detalle: "Consultar documentos" },
  { nombre: "countDocuments", insertar: "countDocuments({})", offset: 16, detalle: "Contar documentos" },
  { nombre: "insertOne", insertar: "insertOne({})", offset: 11, detalle: "Insertar un documento" },
];

const METODOS_COLECCION_SHELL: MethodSuggestionDef[] = [
  { nombre: "find", insertar: "find({})", offset: 6, detalle: "Consultar documentos" },
  { nombre: "findOne", insertar: "findOne({})", offset: 9, detalle: "Obtener un documento" },
  { nombre: "aggregate", insertar: "aggregate([{ $match: {} }])", offset: 21, detalle: "Pipeline de agregación" },
  { nombre: "countDocuments", insertar: "countDocuments({})", offset: 16, detalle: "Contar documentos" },
  { nombre: "distinct", insertar: 'distinct("_id", {})', offset: 10, detalle: "Valores distintos de un campo" },
  { nombre: "insertOne", insertar: "insertOne({})", offset: 11, detalle: "Insertar un documento" },
  { nombre: "insertMany", insertar: "insertMany([{}])", offset: 12, detalle: "Insertar múltiples documentos" },
  { nombre: "updateOne", insertar: "updateOne({}, { $set: {} })", offset: 11, detalle: "Actualizar un documento" },
  { nombre: "updateMany", insertar: "updateMany({}, { $set: {} })", offset: 12, detalle: "Actualizar documentos" },
  { nombre: "deleteOne", insertar: "deleteOne({})", offset: 11, detalle: "Eliminar un documento" },
  { nombre: "deleteMany", insertar: "deleteMany({})", offset: 12, detalle: "Eliminar documentos" },
  { nombre: "getIndexes", insertar: "getIndexes()", offset: 12, detalle: "Listar índices" },
  { nombre: "stats", insertar: "stats()", offset: 7, detalle: "Estadísticas de la colección" },
];

const METODOS_ENCADENADOS_CONSULTA: MethodSuggestionDef[] = [
  { nombre: "sort", insertar: "sort({})", offset: 6, detalle: "Ordenar resultados" },
  { nombre: "limit", insertar: "limit(25)", offset: 8, detalle: "Limitar documentos" },
];

const METODOS_ENCADENADOS_SHELL: MethodSuggestionDef[] = [
  { nombre: "sort", insertar: "sort({})", offset: 6, detalle: "Ordenar resultados" },
  { nombre: "limit", insertar: "limit(25)", offset: 8, detalle: "Limitar documentos" },
  { nombre: "skip", insertar: "skip(0)", offset: 6, detalle: "Saltar documentos" },
  { nombre: "project", insertar: "project({})", offset: 9, detalle: "Proyectar campos" },
  { nombre: "toArray", insertar: "toArray()", offset: 9, detalle: "Convertir cursor a array" },
  { nombre: "forEach", insertar: "forEach((doc) => {\n  \n})", offset: 19, detalle: "Iterar documentos" },
  { nombre: "count", insertar: "count()", offset: 7, detalle: "Contar documentos del cursor" },
  { nombre: "explain", insertar: "explain()", offset: 9, detalle: "Plan de ejecución" },
];

function extraerColeccionActiva(textoAntes: string): string | null {
  const matches = [
    ...textoAntes.matchAll(/db\.(?:getCollection\(\s*["']([^"']+)["']\s*\)|([A-Za-z0-9_$-]+))\./g),
  ];
  const last = matches[matches.length - 1];
  return last ? (last[1] ?? last[2] ?? null) : null;
}

function sugerenciasEn(
  comando: string,
  cursor: number,
  colecciones: string[],
  camposPorColeccion: Record<string, string[]>,
  modo: ConsoleMode
): SugerenciaConsola[] {
  const antes = comando.slice(0, cursor);
  const metodosColeccion = modo === "shell" ? METODOS_COLECCION_SHELL : METODOS_COLECCION_CONSULTA;
  const metodosEncadenados = modo === "shell" ? METODOS_ENCADENADOS_SHELL : METODOS_ENCADENADOS_CONSULTA;

  // 1. Encadenado después de `)...` (ej: `.find({}).s`)
  const chainMatch = /\)\s*\.([A-Za-z0-9_]*)$/.exec(antes);
  if (chainMatch) {
    const pref = chainMatch[1].toLowerCase();
    const desde = cursor - chainMatch[1].length;
    return metodosEncadenados
      .filter((m) => m.nombre.toLowerCase().startsWith(pref))
      .map((m) => ({
        etiqueta: `${m.nombre}()`,
        detalle: m.detalle,
        tipo: "metodo" as const,
        reemplazarDesde: desde,
        reemplazarHasta: cursor,
        textoInsertar: m.insertar,
        offsetCursor: m.offset,
      }));
  }

  // 2. Método después de `db.coleccion.`
  const methodMatch =
    /db\.(?:[A-Za-z0-9_$-]+|getCollection\(\s*["'][^"']+["']\s*\))\.([A-Za-z0-9_]*)$/.exec(antes);
  if (methodMatch) {
    const pref = methodMatch[1].toLowerCase();
    const desde = cursor - methodMatch[1].length;
    return metodosColeccion
      .filter((m) => m.nombre.toLowerCase().startsWith(pref))
      .map((m) => ({
        etiqueta: `${m.nombre}()`,
        detalle: m.detalle,
        tipo: "metodo" as const,
        reemplazarDesde: desde,
        reemplazarHasta: cursor,
        textoInsertar: m.insertar,
        offsetCursor: m.offset,
      }));
  }

  // 3. Colección después de `db.`
  const collMatch = /(?:^|[\s;(=![{,])db\.([A-Za-z0-9_$-]*)$/.exec(antes);
  if (collMatch) {
    const pref = collMatch[1].toLowerCase();
    const desde = cursor - collMatch[1].length;
    return colecciones
      .filter((c) => c.toLowerCase().includes(pref))
      .slice(0, 12)
      .map((c) => ({
        etiqueta: c,
        detalle: "Colección",
        tipo: "coleccion" as const,
        reemplazarDesde: desde,
        reemplazarHasta: cursor,
        textoInsertar: `${c}.`,
      }));
  }

  // 4. Dentro de un argumento `{ ... }` (campos reales + operadores Mongo)
  const lastOpenBrace = antes.lastIndexOf("{");
  const lastCloseBrace = antes.lastIndexOf("}");
  if (lastOpenBrace !== -1 && lastOpenBrace > lastCloseBrace) {
    const subTexto = comando.slice(lastOpenBrace);
    const subCursor = cursor - lastOpenBrace;
    const ctx = contextoEn(subTexto, subCursor);
    const colActiva = extraerColeccionActiva(antes);
    const campos = colActiva ? (camposPorColeccion[colActiva] ?? []) : [];
    const cands: Candidato[] = candidatosEn(ctx, campos);
    return cands.slice(0, 12).map((c) => {
      const ed = aplicarCandidato(subTexto, subCursor, ctx.desde, c.insercion);
      return {
        etiqueta: c.etiqueta,
        detalle: c.detalle ?? "",
        tipo: c.tipo === "campo" ? ("campo" as const) : ("operador" as const),
        reemplazarDesde: lastOpenBrace,
        reemplazarHasta: comando.length,
        textoInsertar: ed.texto,
        offsetCursor: ed.cursor,
      };
    });
  }

  return [];
}

function formatShellOutputJson(output: ShellCellOutput | null): string {
  if (!output) return "";
  if (output.kind === "error") return output.message;
  if (output.res.tipo === "vacio") return output.res.logs.join("\n");
  return JSON.stringify(output.res.valor, null, 2) ?? String(output.res.valor);
}

function AutocompletePopup({
  sugerencias,
  indiceActivo,
  onSelect,
  className,
}: {
  sugerencias: SugerenciaConsola[];
  indiceActivo: number;
  onSelect: (sug: SugerenciaConsola) => void;
  className?: string;
}) {
  return (
    <div
      role="listbox"
      aria-label="Sugerencias de MongoDB"
      className={cn(
        "z-40 max-h-48 overflow-y-auto rounded-md border border-gdb-border bg-popover p-1 shadow-lg",
        className
      )}
    >
      {sugerencias.map((sug, i) => (
        <button
          key={`${sug.tipo}:${sug.etiqueta}`}
          type="button"
          role="option"
          aria-selected={i === indiceActivo}
          onMouseDown={(e) => {
            e.preventDefault();
            onSelect(sug);
          }}
          className={cn(
            "flex w-full items-center justify-between gap-3 rounded px-2 py-1 text-left font-jetbrains text-xs",
            i === indiceActivo
              ? "bg-gdb-listsel text-gdb-fgstrong"
              : "text-gdb-fg hover:bg-gdb-hover"
          )}
        >
          <span className="flex items-center gap-2 truncate">
            <span
              className={cn(
                "rounded px-1 text-[9.5px] uppercase",
                sug.tipo === "coleccion"
                  ? "bg-gdb-okbg text-gdb-okfg"
                  : sug.tipo === "metodo"
                    ? "bg-gdb-accent/15 text-gdb-accent"
                    : sug.tipo === "operador"
                      ? "bg-gdb-contrast text-gdb-const"
                      : "bg-gdb-contrast text-gdb-fgdim"
              )}
            >
              {sug.tipo}
            </span>
            <span className="truncate font-medium">{sug.etiqueta}</span>
          </span>
          <span className="shrink-0 text-[10.5px] text-gdb-muted">{sug.detalle}</span>
        </button>
      ))}
    </div>
  );
}

export function MongoConsole({
  consoleId,
  consoleState,
  session,
  binding,
}: {
  consoleId: string;
  consoleState: SqlConsole;
  session: Session | null;
  binding?: ConsoleBinding | null;
}) {
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const sessionRef = React.useRef(session);
  const bindingRef = React.useRef(binding);
  const loadedSchemaSessionRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    sessionRef.current = session;
    bindingRef.current = binding;
  }, [session, binding]);

  const runWithSession = React.useCallback(
    <T,>(operation: (activeSession: Session) => Promise<T>) =>
      runWithConsoleSession(
        {
          consoleId,
          session: sessionRef.current,
          binding: bindingRef.current,
          onSessionChange: (next) => {
            sessionRef.current = next;
            dispatch({ type: "SET_SESSION", payload: { consoleId, session: next } });
          },
        },
        operation
      ),
    [consoleId, dispatch]
  );

  const splitGroupRef = useGroupRef();
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const backdropRef = React.useRef<HTMLPreElement | null>(null);
  const cellTextareaRefs = React.useRef<Record<string, HTMLTextAreaElement | null>>({});
  const cellBackdropRefs = React.useRef<Record<string, HTMLPreElement | null>>({});

  const [colecciones, setColecciones] = React.useState<string[]>(() => {
    const src = session ?? binding;
    if (!src) return [];
    const cached = loadCachedSchema({
      name: src.name,
      type: src.type,
      database: src.database,
    });
    return (cached?.[0]?.tables ?? []).map((t) => t.name);
  });
  const [camposPorColeccion, setCamposPorColeccion] = React.useState<Record<string, string[]>>({});
  const [loadedSchemaKey, setLoadedSchemaKey] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const currentSchemaKey = session ? `${session.sessionId}:${session.database ?? ""}` : null;
  const cargando = Boolean(currentSchemaKey && loadedSchemaKey !== currentSchemaKey && !error);
  const [conectando, setConectando] = React.useState(false);

  const [modo, setModo] = React.useState<ConsoleMode>(() => consoleState.mongoMode ?? "consulta");
  const [comando, setComando] = React.useState(() =>
    consoleState.mongoMode !== "shell" && consoleState.sql
      ? consoleState.sql
      : "show collections"
  );
  const [celdas, setCeldas] = React.useState<NotebookCell[]>(() => buildInitialCells(consoleState));
  const [activeCellId, setActiveCellId] = React.useState<string>(
    () => consoleState.mongoCells?.[0]?.id ?? "cell-1"
  );
  const [variables, setVariables] = React.useState<string[]>([]);
  const [databases, setDatabases] = React.useState<string[]>(() => appState.databases);
  const [cambiandoDb, setCambiandoDb] = React.useState(false);
  const [activeDbName, setActiveDbName] = React.useState<string | undefined>(
    () => session?.database || binding?.database || "admin"
  );

  const [cursor, setCursor] = React.useState(0);
  const [acAbierto, setAcAbierto] = React.useState(false);
  const [acIndice, setAcIndice] = React.useState(0);
  const [acCellId, setAcCellId] = React.useState<string | null>(null);

  const [ejecutando, setEjecutando] = React.useState(false);
  const [ejecutandoTodo, setEjecutandoTodo] = React.useState(false);
  const [salida, setSalida] = React.useState<ConsoleOutput | null>(null);
  const [copiadoKey, setCopiadoKey] = React.useState<string | null>(null);
  const [saveDialogOpen, setSaveDialogOpen] = React.useState(false);
  const [reiniciando, setReiniciando] = React.useState(false);

  const [prevSavedQueryId, setPrevSavedQueryId] = React.useState(consoleState.activeSavedQueryId);

  const celdasRef = React.useRef(celdas);
  const comandoRef = React.useRef(comando);
  const modoRef = React.useRef(modo);
  const activeCellIdRef = React.useRef(activeCellId);
  const consoleStateRef = React.useRef(consoleState);
  const runningAllRef = React.useRef(false);

  React.useEffect(() => {
    celdasRef.current = celdas;
    comandoRef.current = comando;
    modoRef.current = modo;
    activeCellIdRef.current = activeCellId;
    consoleStateRef.current = consoleState;
  }, [celdas, comando, modo, activeCellId, consoleState]);

  // Hydrate when user opens a different saved query into this console.
  if (consoleState.activeSavedQueryId !== prevSavedQueryId) {
    setPrevSavedQueryId(consoleState.activeSavedQueryId);
    if (consoleState.activeSavedQueryId !== null) {
      const nextModo: ConsoleMode = consoleState.mongoMode ?? "consulta";
      const differs =
        nextModo !== modo ||
        (nextModo === "shell"
          ? !cellsMatchSaved(celdas, consoleState.mongoCells)
          : consoleState.sql !== comando);
      if (differs) {
        setModo(nextModo);
        if (nextModo === "shell") {
          const nextCells = buildInitialCells(consoleState);
          setCeldas(nextCells);
          setActiveCellId(nextCells[0]?.id ?? "cell-1");
          setVariables([]);
        } else {
          setComando(consoleState.sql || "show collections");
          setSalida(null);
        }
      }
    }
  }

  // Sync mode, cells, and SQL snapshot back to AppState.
  const syncedSignatureRef = React.useRef<string>("");
  React.useEffect(() => {
    const serializedCells: SavedMongoCell[] = celdas.map((c) => ({ id: c.id, code: c.code }));
    const sqlText = modo === "shell" ? serializarCeldasComoTexto(serializedCells) : comando;
    const sig = JSON.stringify({ modo, serializedCells, sqlText });
    if (sig === syncedSignatureRef.current) return;
    syncedSignatureRef.current = sig;
    dispatch({
      type: "SET_MONGO_CONSOLE_STATE",
      payload: {
        consoleId,
        mongoMode: modo,
        mongoCells: serializedCells,
        sql: sqlText,
      },
    });
  }, [consoleId, modo, comando, celdas, dispatch]);

  const activeConn = session ?? binding ?? null;
  const propDb = activeConn ? activeConn.database || "admin" : "admin";
  const [prevPropDb, setPrevPropDb] = React.useState(propDb);
  if (propDb !== prevPropDb) {
    setPrevPropDb(propDb);
    setActiveDbName(propDb);
  }
  const displayDb = activeDbName || propDb;
  const opcionesDb = React.useMemo(() => {
    const fuente = databases.length > 0 ? databases : appState.databases;
    const unicas = new Set(fuente);
    if (displayDb) unicas.add(displayDb);
    return [...unicas].sort((a, b) => a.localeCompare(b));
  }, [databases, appState.databases, displayDb]);

  React.useEffect(() => {
    const sessionId = session?.sessionId;
    if (!sessionId) return;
    let vivo = true;
    runWithSession<string[]>((s) => listDatabases(s.sessionId))
      .then(({ result }) => {
        if (vivo && result.length > 0) setDatabases(result);
      })
      .catch(() => undefined);
    return () => {
      vivo = false;
    };
  }, [session?.sessionId, runWithSession]);

  const cambiarBase = React.useCallback(
    async (nuevaBase: string) => {
      const currentSession = sessionRef.current;
      if (
        !currentSession ||
        !nuevaBase ||
        nuevaBase === (currentSession.database || "admin") ||
        cambiandoDb
      ) {
        return;
      }
      setCambiandoDb(true);
      try {
        const nextSession = await switchDatabaseWithConsoleReconnect(
          {
            consoleId,
            session: currentSession,
            binding: bindingRef.current,
            onSessionChange: (next) => {
              sessionRef.current = next;
              dispatch({ type: "SET_SESSION", payload: { consoleId, session: next } });
            },
          },
          nuevaBase
        );
        sessionRef.current = nextSession;
        loadedSchemaSessionRef.current = null;
        setLoadedSchemaKey(null);
        setCamposPorColeccion({});
        setActiveDbName(nextSession.database || nuevaBase);
        dispatch({ type: "SET_SESSION", payload: { consoleId, session: nextSession } });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setCambiandoDb(false);
      }
    },
    [cambiandoDb, consoleId, dispatch]
  );

  const cambiarModo = React.useCallback((nextModo: ConsoleMode) => {
    setModo(nextModo);
    setAcAbierto(false);
    setAcIndice(0);
    setAcCellId(null);
    if (nextModo === "consulta") {
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    } else {
      requestAnimationFrame(() => {
        const targetId = activeCellIdRef.current;
        cellTextareaRefs.current[targetId]?.focus();
      });
    }
  }, []);

  const activeEditorText = React.useMemo(() => {
    if (modo === "consulta") return comando;
    const cell = celdas.find((c) => c.id === (acCellId ?? activeCellId));
    return cell?.code ?? "";
  }, [modo, comando, celdas, acCellId, activeCellId]);

  const colEnCurso = React.useMemo(
    () => extraerColeccionActiva(activeEditorText.slice(0, cursor)),
    [activeEditorText, cursor]
  );

  React.useEffect(() => {
    const activeSessionId = session?.sessionId;
    if (
      !activeSessionId ||
      !colEnCurso ||
      !colecciones.includes(colEnCurso) ||
      camposPorColeccion[colEnCurso]
    ) {
      return;
    }
    let vivo = true;
    mongoFields({ sessionId: activeSessionId, coleccion: colEnCurso })
      .then(({ campos }) => {
        if (vivo) {
          setCamposPorColeccion((prev) => ({ ...prev, [colEnCurso]: campos }));
        }
      })
      .catch(() => {
        // Sin campos el autocompletado sigue ofreciendo operadores.
      });
    return () => {
      vivo = false;
    };
  }, [colEnCurso, colecciones, camposPorColeccion, session?.sessionId]);

  const sugerencias = React.useMemo(
    () =>
      acAbierto
        ? sugerenciasEn(activeEditorText, cursor, colecciones, camposPorColeccion, modo)
        : [],
    [acAbierto, activeEditorText, cursor, colecciones, camposPorColeccion, modo]
  );
  const indiceActivo = sugerencias.length ? Math.min(acIndice, sugerencias.length - 1) : 0;

  const focusCell = React.useCallback((cellId: string, cursorPos?: number) => {
    setActiveCellId(cellId);
    requestAnimationFrame(() => {
      const el = cellTextareaRefs.current[cellId];
      if (!el) return;
      el.focus();
      if (cursorPos !== undefined) {
        el.setSelectionRange(cursorPos, cursorPos);
      }
    });
  }, []);

  function updateCellCode(cellId: string, code: string) {
    setCeldas((prev) => prev.map((c) => (c.id === cellId ? { ...c, code } : c)));
  }

  function aceptarSugerencia(sug: SugerenciaConsola) {
    const nuevoValor =
      activeEditorText.slice(0, sug.reemplazarDesde) +
      sug.textoInsertar +
      activeEditorText.slice(sug.reemplazarHasta);
    const nuevoCursor =
      sug.reemplazarDesde + (sug.offsetCursor ?? sug.textoInsertar.length);

    if (modo === "consulta") {
      setComando(nuevoValor);
      setCursor(nuevoCursor);
      setAcIndice(0);
      setAcAbierto(sug.tipo === "coleccion");
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nuevoCursor, nuevoCursor);
      });
    } else {
      const targetId = acCellId ?? activeCellId;
      updateCellCode(targetId, nuevoValor);
      setCursor(nuevoCursor);
      setAcIndice(0);
      setAcAbierto(sug.tipo === "coleccion");
      focusCell(targetId, nuevoCursor);
    }
  }

  React.useEffect(() => {
    if (!session) return;
    const schemaKey = `${session.sessionId}:${session.database ?? ""}`;
    if (loadedSchemaSessionRef.current === schemaKey) {
      return;
    }
    let vivo = true;
    (async () => {
      try {
        const { result: esquema, session: activeSession } = await runWithSession<SchemaNode[]>(
          (s) => getSchema(s.sessionId)
        );
        if (!vivo) return;
        const resolvedKey = `${activeSession.sessionId}:${activeSession.database ?? ""}`;
        loadedSchemaSessionRef.current = resolvedKey;
        setLoadedSchemaKey(resolvedKey);
        setError(null);
        const lista = (esquema[0]?.tables ?? []).map((t) => t.name);
        setColecciones(lista);
        setActiveDbName((prev) => prev ?? activeSession.database);
        if (lista.length > 0 && !consoleStateRef.current.activeSavedQueryId) {
          setComando((prev) =>
            prev === "show collections" ? `db.${lista[0]}.find({}).limit(25)` : prev
          );
          setCeldas((prev) =>
            prev.length === 1 && prev[0].code === "show collections"
              ? [{ ...prev[0], code: `db.${lista[0]}.find({}).limit(25)` }]
              : prev
          );
        }
      } catch (err) {
        if (vivo) {
          setLoadedSchemaKey(schemaKey);
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      vivo = false;
    };
  }, [session, runWithSession]);

  const conectarAhora = React.useCallback(async () => {
    const b = bindingRef.current;
    if (!b || conectando) return;
    setConectando(true);
    try {
      const { session: nextSession, databaseError } = await wakeBinding(b);
      if (databaseError) {
        toast.warning(`No se pudo abrir la base ${b.database}: ${databaseError}`);
      }
      sessionRef.current = nextSession;
      setActiveDbName(nextSession.database);
      dispatch({ type: "SET_SESSION", payload: { consoleId, session: nextSession } });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setConectando(false);
    }
  }, [conectando, consoleId, dispatch]);

  const ejecutarConsulta = React.useCallback(async () => {
    const cmdActual = comandoRef.current;
    const parsed = parseMongoCommand(cmdActual);
    if (parsed.type === "unsupported") {
      setSalida({ kind: "error", message: parsed.reason });
      return;
    }

    let docObj: Record<string, unknown> | undefined;
    if (parsed.type === "insertOne") {
      try {
        const v = JSON.parse(parsed.documento) as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          throw new Error("El documento debe ser un objeto JSON válido.");
        }
        docObj = v as Record<string, unknown>;
      } catch (parseErr) {
        const msg =
          parseErr instanceof Error ? `JSON inválido: ${parseErr.message}` : "JSON inválido";
        setSalida({ kind: "error", message: msg.replace(/^Error:\s*/, "") });
        return;
      }
    }

    setEjecutando(true);
    const t0 = performance.now();
    try {
      const { result: nextSalida } = await runWithSession<ConsoleOutput>(async (activeSession) => {
        if (parsed.type === "showCollections") {
          const esquema = await getSchema(activeSession.sessionId);
          const items = (esquema[0]?.tables ?? []).map((t) => t.name);
          return { kind: "collections", items, ms: Math.round(performance.now() - t0) };
        }
        if (parsed.type === "count") {
          const { total } = await mongoCount({
            sessionId: activeSession.sessionId,
            coleccion: parsed.coleccion,
            filtro: parsed.filtro,
          });
          return {
            kind: "count",
            coleccion: parsed.coleccion,
            total,
            ms: Math.round(performance.now() - t0),
          };
        }
        if (parsed.type === "insertOne") {
          if (!docObj) {
            throw new Error("El documento debe ser un objeto JSON válido.");
          }
          const { documento: insertado } = await mongoInsert({
            sessionId: activeSession.sessionId,
            coleccion: parsed.coleccion,
            documento: docObj,
          });
          return {
            kind: "inserted",
            coleccion: parsed.coleccion,
            id: String(insertado._id ?? "ok"),
            ms: Math.round(performance.now() - t0),
          };
        }
        const res = await mongoFind({
          sessionId: activeSession.sessionId,
          coleccion: parsed.coleccion,
          filtro: parsed.filtro,
          orden: parsed.orden || undefined,
          skip: 0,
          limit: parsed.limit,
        });
        return {
          kind: "docs",
          coleccion: parsed.coleccion,
          res,
          ms: Math.round(performance.now() - t0),
        };
      });

      if (nextSalida.kind === "collections") {
        setColecciones(nextSalida.items);
      }
      setSalida(nextSalida);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSalida({ kind: "error", message: msg.replace(/^Error:\s*/, "") });
    } finally {
      setEjecutando(false);
    }
  }, [runWithSession]);

  const ejecutarCelda = React.useCallback(
    async (cellId: string): Promise<boolean> => {
      const target = celdasRef.current.find((c) => c.id === cellId);
      if (!target) return false;
      if (!target.code.trim()) {
        setCeldas((prev) =>
          prev.map((c) =>
            c.id === cellId
              ? {
                  ...c,
                  running: false,
                  output: { kind: "error", message: "Escribe un script de MongoDB para ejecutar." },
                  collapsed: false,
                }
              : c
          )
        );
        return false;
      }

      setCeldas((prev) => prev.map((c) => (c.id === cellId ? { ...c, running: true } : c)));
      try {
        const { result: res } = await runWithSession<MongoShellResult>((activeSession) =>
          mongoShell({
            sessionId: activeSession.sessionId,
            script: target.code,
            kernelId: consoleId,
          })
        );
        setCeldas((prev) =>
          prev.map((c) =>
            c.id === cellId
              ? {
                  ...c,
                  running: false,
                  executionCount: res.executionCount ?? c.executionCount,
                  output: { kind: "shell", res },
                  collapsed: false,
                }
              : c
          )
        );
        if (res.variables) setVariables(res.variables);
        if (res.baseActiva) {
          setActiveDbName(res.baseActiva);
          const currentSession = sessionRef.current;
          if (currentSession && res.baseActiva !== (currentSession.database || "admin")) {
            void switchDatabaseWithConsoleReconnect(
              {
                consoleId,
                session: currentSession,
                binding: bindingRef.current,
                onSessionChange: (next) => {
                  sessionRef.current = next;
                  dispatch({ type: "SET_SESSION", payload: { consoleId, session: next } });
                },
              },
              res.baseActiva
            )
              .then((nextSession) => {
                sessionRef.current = nextSession;
                loadedSchemaSessionRef.current = null;
                setLoadedSchemaKey(null);
                setCamposPorColeccion({});
                dispatch({ type: "SET_SESSION", payload: { consoleId, session: nextSession } });
              })
              .catch(() => undefined);
          }
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setCeldas((prev) =>
          prev.map((c) =>
            c.id === cellId
              ? {
                  ...c,
                  running: false,
                  output: { kind: "error", message: msg.replace(/^Error:\s*/, "") },
                  collapsed: false,
                }
              : c
          )
        );
        return false;
      }
    },
    [consoleId, dispatch, runWithSession]
  );

  const ejecutarTodo = React.useCallback(async () => {
    if (runningAllRef.current) return;
    runningAllRef.current = true;
    setEjecutandoTodo(true);
    try {
      const ids = celdasRef.current.map((c) => c.id);
      for (const id of ids) {
        const ok = await ejecutarCelda(id);
        if (!ok) break;
      }
    } finally {
      runningAllRef.current = false;
      setEjecutandoTodo(false);
    }
  }, [ejecutarCelda]);

  const agregarCelda = React.useCallback(
    (afterCellId?: string): string => {
      const newId = crypto.randomUUID();
      const newCell: NotebookCell = {
        id: newId,
        code: "",
        running: false,
        executionCount: null,
        output: null,
        collapsed: false,
      };
      setCeldas((prev) => {
        if (!afterCellId) return [...prev, newCell];
        const idx = prev.findIndex((c) => c.id === afterCellId);
        if (idx === -1) return [...prev, newCell];
        return [...prev.slice(0, idx + 1), newCell, ...prev.slice(idx + 1)];
      });
      focusCell(newId, 0);
      return newId;
    },
    [focusCell]
  );

  const eliminarCelda = React.useCallback(
    (cellId: string) => {
      setCeldas((prev) => {
        if (prev.length <= 1) return prev;
        const idx = prev.findIndex((c) => c.id === cellId);
        const next = prev.filter((c) => c.id !== cellId);
        if (activeCellIdRef.current === cellId && next.length > 0) {
          const fallback = next[Math.min(idx, next.length - 1)];
          focusCell(fallback.id);
        }
        return next;
      });
    },
    [focusCell]
  );

  const moverCelda = React.useCallback((cellId: string, delta: -1 | 1) => {
    setCeldas((prev) => {
      const idx = prev.findIndex((c) => c.id === cellId);
      const targetIdx = idx + delta;
      if (idx === -1 || targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(targetIdx, 0, item);
      return copy;
    });
  }, []);

  const limpiarSalidaCelda = React.useCallback((cellId: string) => {
    setCeldas((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, output: null, collapsed: false } : c))
    );
  }, []);

  const alternarColapsoSalida = React.useCallback((cellId: string) => {
    setCeldas((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, collapsed: !c.collapsed } : c))
    );
  }, []);

  const reiniciarEstado = React.useCallback(async () => {
    if (reiniciando) return;
    setReiniciando(true);
    try {
      if (sessionRef.current) {
        await mongoShellReset({
          sessionId: sessionRef.current.sessionId,
          kernelId: consoleId,
        });
      }
      setCeldas((prev) => prev.map((c) => ({ ...c, executionCount: null })));
      setVariables([]);
      setActiveDbName(sessionRef.current?.database || bindingRef.current?.database || "admin");
      toast.success("Estado del kernel reiniciado");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setReiniciando(false);
    }
  }, [consoleId, reiniciando]);

  const guardar = React.useCallback(async () => {
    const currentModo = modoRef.current;
    const serializedCells: SavedMongoCell[] | undefined =
      currentModo === "shell"
        ? celdasRef.current.map((c) => ({ id: c.id, code: c.code }))
        : undefined;
    const sqlText =
      currentModo === "shell"
        ? serializarCeldasComoTexto(serializedCells ?? [])
        : comandoRef.current.trim();

    if (!sqlText) {
      toast.info("Escribe un comando o script antes de guardar");
      return;
    }

    const activeId = consoleStateRef.current.activeSavedQueryId;
    if (!activeId) {
      setSaveDialogOpen(true);
      return;
    }

    const saveMode: SavedQueryMode =
      currentModo === "shell" ? "mongo-shell" : "mongo-consulta";
    try {
      const updated = await apiUpdateSavedQuery(activeId, {
        sql: sqlText,
        mode: saveMode,
        ...(saveMode === "mongo-shell" ? { cells: serializedCells } : {}),
      });
      setPrevSavedQueryId(updated.id);
      dispatch({ type: "UPSERT_SAVED_QUERY", payload: updated });
      dispatch({
        type: "SET_ACTIVE_SAVED_QUERY",
        payload: { id: updated.id, sql: updated.sql, name: updated.name },
      });
      toast.success("Consulta actualizada");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [dispatch]);

  React.useEffect(() => {
    const onSaveEvent = () => {
      void guardar();
    };
    const onExecuteAllEvent = () => {
      if (modoRef.current === "shell") {
        void ejecutarTodo();
      } else {
        void ejecutarConsulta();
      }
    };
    const onExecuteEvent = () => {
      if (modoRef.current === "shell") {
        void ejecutarCelda(activeCellIdRef.current);
      } else {
        void ejecutarConsulta();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void guardar();
      }
    };
    window.addEventListener("gestordb:save-query", onSaveEvent);
    window.addEventListener("gestordb:execute-all", onExecuteAllEvent);
    window.addEventListener("gestordb:execute", onExecuteEvent);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("gestordb:save-query", onSaveEvent);
      window.removeEventListener("gestordb:execute-all", onExecuteAllEvent);
      window.removeEventListener("gestordb:execute", onExecuteEvent);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [guardar, ejecutarTodo, ejecutarConsulta, ejecutarCelda]);

  const primeraCol = colecciones[0] ?? "coleccion";

  const insertarSnippet = React.useCallback(
    (texto: string) => {
      if (modoRef.current === "consulta") {
        setComando(texto);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      const targetId = activeCellIdRef.current;
      updateCellCode(targetId, texto);
      focusCell(targetId, texto.length);
    },
    [focusCell]
  );

  const copiarTexto = React.useCallback((key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiadoKey(key);
    setTimeout(() => {
      setCopiadoKey((prev) => (prev === key ? null : prev));
    }, 1200);
  }, []);

  const salidaJson = React.useMemo(() => {
    if (!salida) return "";
    if (salida.kind === "docs") return JSON.stringify(salida.res.documentos, null, 2);
    if (salida.kind === "collections") return JSON.stringify(salida.items, null, 2);
    if (salida.kind === "count")
      return JSON.stringify({ coleccion: salida.coleccion, total: salida.total }, null, 2);
    if (salida.kind === "inserted") return JSON.stringify({ insertedId: salida.id }, null, 2);
    if (salida.kind === "shell") {
      if (salida.res.tipo === "vacio") return salida.res.logs.join("\n");
      return JSON.stringify(salida.res.valor, null, 2) ?? String(salida.res.valor);
    }
    return salida.message;
  }, [salida]);

  const shellColeccion = salida?.kind === "shell" ? salida.res.coleccion : undefined;
  const openCollectionSchema =
    salida?.kind === "shell" && salida.res.baseActiva
      ? salida.res.baseActiva
      : activeDbName || activeConn?.database || "";

  const savePreviewSql =
    modo === "shell"
      ? serializarCeldasComoTexto(celdas.map((c) => ({ id: c.id, code: c.code })))
      : comando;

  return (
    <div className="flex h-full min-h-0 flex-col bg-gdb-editor">
      {/* Barra contextual de la consola Mongo */}
      <div
        role="toolbar"
        aria-label="Acciones de consola MongoDB"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-gdb-sep bg-gdb-chrome px-3 py-1.5"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="Modo de consola"
            className="inline-flex items-center rounded border border-gdb-sep bg-gdb-contrast p-0.5"
          >
            <button
              type="button"
              aria-pressed={modo === "consulta"}
              onClick={() => cambiarModo("consulta")}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-gdb-fgdim transition-colors hover:text-gdb-fgstrong aria-[pressed=true]:bg-gdb-listsel aria-[pressed=true]:text-gdb-fgstrong"
            >
              Consulta
            </button>
            <button
              type="button"
              aria-pressed={modo === "shell"}
              onClick={() => cambiarModo("shell")}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-gdb-fgdim transition-colors hover:text-gdb-fgstrong aria-[pressed=true]:bg-gdb-listsel aria-[pressed=true]:text-gdb-fgstrong"
            >
              Mongo Shell (JS)
            </button>
          </div>
          <span role="separator" aria-orientation="vertical" className="h-4 w-px bg-gdb-sep" />

          {modo === "consulta" ? (
            <>
              <Button
                size="sm"
                onClick={() => void ejecutarConsulta()}
                disabled={ejecutando}
                title="Ejecutar comando MongoDB (Cmd/Ctrl+⏎)"
                className="h-7 gap-1.5 bg-primary px-2.5 text-primary-foreground hover:bg-primary/90"
              >
                <IjIcon name="run" />
                {ejecutando ? "Ejecutando…" : "Ejecutar"}
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void guardar()}
                title="Guardar consulta (⌘S)"
                className="h-7 gap-1 px-2 text-[11px]"
              >
                <IjIcon name="save" />
                Guardar
              </Button>
              <span className="h-4 w-px bg-gdb-sep" aria-hidden />
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet(`db.${primeraCol}.find({}).limit(25)`)}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                find()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet(`db.${primeraCol}.countDocuments({})`)}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                countDocuments()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet("show collections")}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                show collections
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                onClick={() => void ejecutarTodo()}
                disabled={ejecutandoTodo}
                title="Ejecutar todas las celdas de arriba hacia abajo"
                className="h-7 gap-1.5 bg-primary px-2.5 text-primary-foreground hover:bg-primary/90"
              >
                <IjIcon name="runAll" />
                {ejecutandoTodo ? "Ejecutando…" : "Ejecutar todo"}
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => agregarCelda(activeCellId)}
                title="Agregar nueva celda debajo de la celda activa"
                className="h-7 gap-1 px-2 text-[11px]"
              >
                <IjIcon name="add" />
                Celda
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void reiniciarEstado()}
                disabled={reiniciando}
                title="Reiniciar variables y base activa del kernel JS"
                className="h-7 gap-1 px-2 text-[11px]"
              >
                <IjIcon name="refresh" />
                Reiniciar estado
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void guardar()}
                title="Guardar notebook (⌘S)"
                className="h-7 gap-1 px-2 text-[11px]"
              >
                <IjIcon name="save" />
                Guardar
              </Button>
              <span className="h-4 w-px bg-gdb-sep" aria-hidden />
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet(`db.${primeraCol}.find({}).limit(25)`)}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                find()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  insertarSnippet(
                    `db.${primeraCol}.aggregate([\n  { $match: {} },\n  { $limit: 25 }\n])`
                  )
                }
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                aggregate()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet(`db.${primeraCol}.findOne({})`)}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                findOne()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet(`db.${primeraCol}.distinct("_id", {})`)}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                distinct()
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => insertarSnippet("show collections")}
                className="h-6 font-jetbrains text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
              >
                show collections
              </Button>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-gdb-fgdim">
          {modo === "shell" && variables.length > 0 && (
            <span
              title={`Variables persistidas: ${variables.join(", ")}`}
              className="rounded border border-gdb-sep bg-gdb-contrast px-1.5 py-0.5 font-jetbrains text-[10.5px] text-gdb-fg"
            >
              {variables.length} {variables.length === 1 ? "var" : "vars"}
            </span>
          )}
          <IjIcon name="mongodb" className="size-3.5 text-gdb-enginemongo" />
          {session ? (
            <>
              <span className="font-jetbrains text-[11px] text-gdb-fg">
                {activeConn?.name ?? "Sin conexión"}
              </span>
              <Select
                value={displayDb}
                onValueChange={(v) => v && void cambiarBase(v)}
                disabled={cambiandoDb}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Seleccionar base de datos"
                  className="h-6 min-w-[110px] max-w-[190px] gap-1.5 rounded border-gdb-border bg-gdb-field px-2 py-0.5 font-jetbrains text-[11px] text-gdb-fgstrong hover:bg-gdb-hover focus-visible:border-gdb-focus focus-visible:ring-0"
                >
                  <SelectValue placeholder="Base de datos">
                    {(value: string) => (
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <IjIcon name="database" className="size-3 shrink-0" />
                        <span className="truncate">{value || displayDb}</span>
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="min-w-[--anchor-width] max-w-xs border-gdb-border bg-popover p-1 text-gdb-fg shadow-lg">
                  {opcionesDb.map((dbName) => (
                    <SelectItem
                      key={dbName}
                      value={dbName}
                      className="rounded px-2 py-1 font-jetbrains text-[11px] text-gdb-fg focus:bg-gdb-listsel focus:text-gdb-fgstrong data-[selected]:bg-primary/15 data-[selected]:text-primary"
                    >
                      <span className="flex items-center gap-2">
                        <IjIcon name="database" className="size-3 shrink-0" />
                        <span className="truncate">{dbName}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          ) : (
            <span className="font-jetbrains text-[11px] text-gdb-fg">
              {activeConn?.name ?? "Sin conexión"} · {displayDb}
            </span>
          )}
          {!session && binding && (
            <Button
              size="xs"
              variant="outline"
              disabled={conectando}
              onClick={() => void conectarAhora()}
              className="h-6 px-2 text-[11px]"
            >
              {conectando ? "Conectando…" : "Conectar"}
            </Button>
          )}
        </div>
      </div>

      {/* Accesos rápidos a colecciones */}
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-gdb-sep bg-gdb-chrome/50 px-3 py-1.5 scrollbar-thin">
        <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-gdb-muted">
          Colecciones ({colecciones.length}):
        </span>
        {cargando && <span className="text-[11px] text-gdb-muted">Cargando…</span>}
        {error && <span className="text-[11px] text-gdb-dangerfg">{error}</span>}
        {!session && binding && colecciones.length === 0 && !cargando && (
          <span className="text-[11px] text-gdb-muted">
            Conexión en espera (se conecta al ejecutar)
          </span>
        )}
        {colecciones.map((nombre) => (
          <button
            key={nombre}
            type="button"
            onClick={() =>
              dispatch({
                type: "OPEN_TABLE_TAB",
                payload: { schema: activeDbName || activeConn?.database || "", table: nombre },
              })
            }
            onDoubleClick={() => insertarSnippet(`db.${nombre}.find({}).limit(25)`)}
            title={`Clic: abrir colección ${nombre} en pestaña · Doble clic: usar en consola`}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded border border-gdb-sep/80 bg-gdb-editor px-2 py-0.5 font-jetbrains text-[11px] text-gdb-fg transition-colors hover:border-gdb-accent/60 hover:bg-gdb-rowhover"
            )}
          >
            <IjIcon name="table" className="size-3 text-gdb-icotbl" />
            <span>{nombre}</span>
          </button>
        ))}
      </div>

      {modo === "consulta" ? (
        /* Split vertical redimensionable en modo Consulta: Editor arriba, Salida abajo */
        <Group orientation="vertical" groupRef={splitGroupRef} className="min-h-0 flex-1">
          <Panel id="mongo-editor-panel" defaultSize="35" minSize="18">
            <div className="relative flex h-full min-h-0 flex-col bg-gdb-editor p-3">
              <div className="relative min-h-0 flex-1 overflow-hidden rounded border border-gdb-sep bg-gdb-field focus-within:border-gdb-accent">
                <pre
                  ref={backdropRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 m-0 h-full w-full overflow-auto whitespace-pre-wrap break-words p-2.5 font-jetbrains text-xs leading-relaxed text-gdb-fgstrong"
                >
                  <HighlightedLines text={comando} />
                </pre>
                <textarea
                  ref={textareaRef}
                  value={comando}
                  onScroll={(e) => {
                    if (backdropRef.current) {
                      backdropRef.current.scrollTop = e.currentTarget.scrollTop;
                      backdropRef.current.scrollLeft = e.currentTarget.scrollLeft;
                    }
                  }}
                  onChange={(e) => {
                    setComando(e.target.value);
                    setCursor(e.target.selectionStart ?? e.target.value.length);
                    setAcAbierto(true);
                    setAcIndice(0);
                  }}
                  onClick={(e) => {
                    setCursor(e.currentTarget.selectionStart ?? comando.length);
                  }}
                  onBlur={() => {
                    setTimeout(() => setAcAbierto(false), 120);
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      setAcAbierto(false);
                      void ejecutarConsulta();
                      return;
                    }
                    if (e.ctrlKey && e.code === "Space") {
                      e.preventDefault();
                      setCursor(e.currentTarget.selectionStart ?? comando.length);
                      setAcAbierto(true);
                      return;
                    }
                    if (sugerencias.length > 0 && acAbierto) {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setAcIndice((i) => (i + 1) % sugerencias.length);
                        return;
                      }
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setAcIndice((i) => (i - 1 + sugerencias.length) % sugerencias.length);
                        return;
                      }
                      if (e.key === "Tab" || e.key === "Enter") {
                        e.preventDefault();
                        aceptarSugerencia(sugerencias[indiceActivo]);
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setAcAbierto(false);
                        return;
                      }
                    }
                  }}
                  spellCheck={false}
                  aria-label="Consola de comandos MongoDB"
                  placeholder={`db.${primeraCol}.find({ "activo": true }).sort({ "_id": -1 }).limit(25)`}
                  className="relative z-10 block h-full w-full resize-none overflow-auto bg-transparent p-2.5 font-jetbrains text-xs leading-relaxed text-transparent caret-gdb-fgstrong outline-none placeholder:text-gdb-muted selection:bg-gdb-accent/25"
                />
              </div>

              {acAbierto && sugerencias.length > 0 && (
                <AutocompletePopup
                  sugerencias={sugerencias}
                  indiceActivo={indiceActivo}
                  onSelect={aceptarSugerencia}
                  className="absolute right-3 bottom-9 left-3"
                />
              )}

              <div className="mt-1.5 flex shrink-0 items-center justify-between gap-2 text-[11px] text-gdb-muted">
                <span className="truncate">
                  Soporta <code className="text-gdb-fg">find().sort().limit()</code>,{" "}
                  <code className="text-gdb-fg">countDocuments()</code>,{" "}
                  <code className="text-gdb-fg">insertOne()</code> y{" "}
                  <code className="text-gdb-fg">show collections</code>
                </span>
                <span className="shrink-0 font-jetbrains">Tab/⏎ Autocompletar · ⌘⏎ Ejecutar</span>
              </div>
            </div>
          </Panel>

          <Separator className="relative h-px cursor-row-resize bg-gdb-sep transition-colors hover:bg-gdb-accent data-[resize-handle-active]:bg-gdb-accent after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']" />

          <Panel id="mongo-output-panel" defaultSize="65" minSize="18">
            <div className="flex h-full min-h-0 flex-col overflow-hidden bg-gdb-editor">
              {salida ? (
                <>
                  <div className="flex shrink-0 items-center justify-between border-b border-gdb-sep bg-gdb-th px-3 py-1 text-[11px] text-gdb-fgdim">
                    <span>
                      {salida.kind === "docs" &&
                        `${salida.coleccion} · ${salida.res.documentos.length} de ${salida.res.total} documentos · ${salida.ms}ms`}
                      {salida.kind === "count" &&
                        `${salida.coleccion} · total: ${salida.total} · ${salida.ms}ms`}
                      {salida.kind === "collections" &&
                        `${salida.items.length} colecciones · ${salida.ms}ms`}
                      {salida.kind === "inserted" &&
                        `Documento insertado en ${salida.coleccion} · ${salida.ms}ms`}
                      {salida.kind === "shell" && (
                        <>
                          {salida.res.baseActiva ? `${salida.res.baseActiva} · ` : ""}
                          {salida.res.tipo === "documentos" && Array.isArray(salida.res.valor)
                            ? `${salida.res.coleccion ? `${salida.res.coleccion} · ` : ""}${salida.res.valor.length} documentos${salida.res.truncado ? ` (truncado a ${salida.res.limiteAplicado ?? salida.res.valor.length})` : ""}`
                            : salida.res.tipo === "vacio"
                              ? salida.res.logs.length > 0
                                ? `${salida.res.logs.length} líneas de salida`
                                : "Completado sin retorno"
                              : "Resultado"}
                          {` · ${salida.res.ms}ms`}
                        </>
                      )}
                      {salida.kind === "error" && "Error de ejecución"}
                    </span>
                    {salida.kind !== "error" && (
                      <div className="flex items-center gap-1.5">
                        {(salida.kind === "docs" || shellColeccion) && (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              dispatch({
                                type: "OPEN_TABLE_TAB",
                                payload: {
                                  schema: openCollectionSchema,
                                  table:
                                    salida.kind === "docs"
                                      ? salida.coleccion
                                      : (shellColeccion as string),
                                },
                              })
                            }
                            className="h-5 px-2 text-[11px]"
                          >
                            Abrir colección
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => copiarTexto("consulta", salidaJson)}
                          className="h-5 px-2 text-[11px]"
                        >
                          {copiadoKey === "consulta"
                            ? "Copiado"
                            : salida.kind === "shell" && salida.res.tipo === "vacio"
                              ? "Copiar"
                              : "Copiar JSON"}
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto p-3">
                    {salida.kind === "error" ? (
                      <div className="rounded border border-gdb-dangerborder bg-gdb-dangerbg px-3 py-2 font-jetbrains text-xs text-gdb-dangerfg">
                        {salida.message}
                      </div>
                    ) : (
                      <pre className="select-text whitespace-pre-wrap break-words font-jetbrains text-xs leading-relaxed text-gdb-fgstrong">
                        <HighlightedLines text={salidaJson} />
                      </pre>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center px-6 text-center text-xs text-gdb-muted">
                  Ejecuta un comando arriba con ⌘⏎ o haz clic en una colección para abrir su vista de documentos.
                </div>
              )}
            </div>
          </Panel>
        </Group>
      ) : (
        /* Modo Mongo Shell (JS) — Notebook tipo Jupyter con celdas y kernel persistente */
        <div className="min-h-0 flex-1 overflow-y-auto bg-gdb-editor">
          <div className="space-y-3 p-3">
            {celdas.map((cell, index) => {
              const isActive = cell.id === activeCellId;
              const lineCount = Math.max(5, cell.code.split("\n").length);
              const editorHeight = Math.min(420, Math.max(110, lineCount * 20 + 20));
              const cellOutJson = formatShellOutputJson(cell.output);
              const cellOutRes = cell.output?.kind === "shell" ? cell.output.res : null;
              const inLabel = cell.running
                ? "In [*]:"
                : cell.executionCount !== null
                  ? `In [${cell.executionCount}]:`
                  : "In [ ]:";

              return (
                <div
                  key={cell.id}
                  onMouseDown={() => setActiveCellId(cell.id)}
                  className={cn(
                    "rounded-md border bg-gdb-chrome/40 transition-colors",
                    isActive ? "border-gdb-accent/70" : "border-gdb-sep"
                  )}
                >
                  {/* Cabecera de celda */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gdb-sep bg-gdb-chrome/70 px-2.5 py-1">
                    <div className="flex items-center gap-2 text-[11px]">
                      <span
                        className={cn(
                          "font-jetbrains font-semibold tabular-nums",
                          cell.running
                            ? "text-gdb-accent"
                            : cell.executionCount !== null
                              ? "text-gdb-okfg"
                              : "text-gdb-fgdim"
                        )}
                      >
                        {inLabel}
                      </span>
                      {cellOutRes && (
                        <span className="font-jetbrains text-[10.5px] text-gdb-muted">
                          {cellOutRes.ms}ms
                          {cellOutRes.baseActiva ? ` · ${cellOutRes.baseActiva}` : ""}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={cell.running}
                        onClick={() => void ejecutarCelda(cell.id)}
                        title="Ejecutar esta celda (⌘⏎ · ⇧⏎ para avanzar)"
                        className="h-6 gap-1 px-2 text-[11px] text-gdb-fg hover:text-gdb-fgstrong"
                      >
                        <IjIcon name="run" />
                        <span>{cell.running ? "Ejecutando…" : "Ejecutar"}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => agregarCelda(cell.id)}
                        title="Agregar celda debajo"
                        className="h-6 gap-1 px-1.5 text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
                      >
                        <IjIcon name="add" />
                        <span>Abajo</span>
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={index === 0}
                        onClick={() => moverCelda(cell.id, -1)}
                        title="Subir celda"
                        aria-label="Subir celda"
                        className="text-gdb-fgdim hover:text-gdb-fgstrong"
                      >
                        <IjIcon name="chevronDown" className="rotate-180" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={index === celdas.length - 1}
                        onClick={() => moverCelda(cell.id, 1)}
                        title="Bajar celda"
                        aria-label="Bajar celda"
                        className="text-gdb-fgdim hover:text-gdb-fgstrong"
                      >
                        <IjIcon name="chevronDown" />
                      </Button>
                      {cell.output && (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => limpiarSalidaCelda(cell.id)}
                          title="Limpiar salida de esta celda"
                          className="h-6 px-1.5 text-[11px] text-gdb-fgdim hover:text-gdb-fgstrong"
                        >
                          Limpiar salida
                        </Button>
                      )}
                      {celdas.length > 1 && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          onClick={() => eliminarCelda(cell.id)}
                          title="Eliminar celda"
                          aria-label="Eliminar celda"
                          className="text-gdb-fgdim hover:bg-gdb-dangerbg hover:text-gdb-dangerfg"
                        >
                          <IjIcon name="delete" />
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Editor resaltado autoajustable de la celda */}
                  <div className="relative p-2">
                    <div
                      className="relative overflow-hidden rounded border border-gdb-sep bg-gdb-field focus-within:border-gdb-accent"
                      style={{ height: `${editorHeight}px` }}
                    >
                      <pre
                        ref={(el) => {
                          cellBackdropRefs.current[cell.id] = el;
                        }}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 m-0 h-full w-full overflow-auto whitespace-pre-wrap break-words p-2.5 font-jetbrains text-xs leading-5 text-gdb-fgstrong"
                      >
                        <HighlightedLines text={cell.code} />
                      </pre>
                      <textarea
                        ref={(el) => {
                          cellTextareaRefs.current[cell.id] = el;
                        }}
                        value={cell.code}
                        onFocus={() => setActiveCellId(cell.id)}
                        onScroll={(e) => {
                          const bd = cellBackdropRefs.current[cell.id];
                          if (bd) {
                            bd.scrollTop = e.currentTarget.scrollTop;
                            bd.scrollLeft = e.currentTarget.scrollLeft;
                          }
                        }}
                        onChange={(e) => {
                          updateCellCode(cell.id, e.target.value);
                          setCursor(e.target.selectionStart ?? e.target.value.length);
                          setAcCellId(cell.id);
                          setAcAbierto(true);
                          setAcIndice(0);
                        }}
                        onClick={(e) => {
                          setActiveCellId(cell.id);
                          setAcCellId(cell.id);
                          setCursor(e.currentTarget.selectionStart ?? cell.code.length);
                        }}
                        onBlur={() => {
                          setTimeout(() => setAcAbierto(false), 120);
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            setAcAbierto(false);
                            void ejecutarCelda(cell.id);
                            return;
                          }
                          if (e.shiftKey && e.key === "Enter") {
                            e.preventDefault();
                            setAcAbierto(false);
                            const currentCells = celdasRef.current;
                            const idx = currentCells.findIndex((c) => c.id === cell.id);
                            if (idx !== -1 && idx < currentCells.length - 1) {
                              focusCell(currentCells[idx + 1].id);
                            } else {
                              agregarCelda(cell.id);
                            }
                            void ejecutarCelda(cell.id);
                            return;
                          }
                          if (e.ctrlKey && e.code === "Space") {
                            e.preventDefault();
                            setAcCellId(cell.id);
                            setCursor(e.currentTarget.selectionStart ?? cell.code.length);
                            setAcAbierto(true);
                            return;
                          }
                          if (acAbierto && acCellId === cell.id && sugerencias.length > 0) {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              setAcIndice((i) => (i + 1) % sugerencias.length);
                              return;
                            }
                            if (e.key === "ArrowUp") {
                              e.preventDefault();
                              setAcIndice((i) => (i - 1 + sugerencias.length) % sugerencias.length);
                              return;
                            }
                            if (e.key === "Tab" || e.key === "Enter") {
                              e.preventDefault();
                              aceptarSugerencia(sugerencias[indiceActivo]);
                              return;
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setAcAbierto(false);
                              return;
                            }
                          }
                          if (e.key === "Tab" && !e.shiftKey) {
                            e.preventDefault();
                            const el = e.currentTarget;
                            const start = el.selectionStart ?? cell.code.length;
                            const end = el.selectionEnd ?? start;
                            const nextValue = cell.code.slice(0, start) + "  " + cell.code.slice(end);
                            const nextPos = start + 2;
                            updateCellCode(cell.id, nextValue);
                            setCursor(nextPos);
                            requestAnimationFrame(() => {
                              const targetEl = cellTextareaRefs.current[cell.id];
                              if (!targetEl) return;
                              targetEl.selectionStart = nextPos;
                              targetEl.selectionEnd = nextPos;
                            });
                          }
                        }}
                        spellCheck={false}
                        aria-label={`Celda ${index + 1} Mongo Shell JavaScript`}
                        placeholder={`const total = db.${primeraCol}.countDocuments({});\nprint("Total:", total);\ndb.${primeraCol}.find({}).sort({ _id: -1 }).limit(25)`}
                        className="relative z-10 block h-full w-full resize-none overflow-auto bg-transparent p-2.5 font-jetbrains text-xs leading-5 text-transparent caret-gdb-fgstrong outline-none placeholder:text-gdb-muted selection:bg-gdb-accent/25"
                      />
                    </div>

                    {acAbierto && acCellId === cell.id && sugerencias.length > 0 && (
                      <AutocompletePopup
                        sugerencias={sugerencias}
                        indiceActivo={indiceActivo}
                        onSelect={aceptarSugerencia}
                        className="mt-1"
                      />
                    )}
                  </div>

                  {/* Salida inline de la celda */}
                  {cell.output && (
                    <div className="border-t border-gdb-sep bg-gdb-editor/90">
                      <div className="flex items-center justify-between border-b border-gdb-sep/60 bg-gdb-th px-2.5 py-1 text-[11px] text-gdb-fgdim">
                        <span className="flex items-center gap-2">
                          <span className="font-jetbrains font-semibold text-gdb-fg">
                            {cell.output.kind === "error"
                              ? "Error:"
                              : cell.executionCount !== null
                                ? `Out [${cell.executionCount}]:`
                                : "Out:"}
                          </span>
                          {cellOutRes && (
                            <span>
                              {cellOutRes.tipo === "documentos" && Array.isArray(cellOutRes.valor)
                                ? `${cellOutRes.coleccion ? `${cellOutRes.coleccion} · ` : ""}${cellOutRes.valor.length} documentos${cellOutRes.truncado ? ` (truncado a ${cellOutRes.limiteAplicado ?? cellOutRes.valor.length})` : ""}`
                                : cellOutRes.tipo === "vacio"
                                  ? cellOutRes.logs.length > 0
                                    ? `${cellOutRes.logs.length} líneas de salida`
                                    : "Completado sin retorno"
                                  : "Resultado"}
                            </span>
                          )}
                        </span>

                        <div className="flex items-center gap-1">
                          {cellOutRes?.coleccion && (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                dispatch({
                                  type: "OPEN_TABLE_TAB",
                                  payload: {
                                    schema:
                                      cellOutRes.baseActiva ||
                                      activeDbName ||
                                      activeConn?.database ||
                                      "",
                                    table: cellOutRes.coleccion as string,
                                  },
                                })
                              }
                              className="h-5 px-2 text-[11px]"
                            >
                              Abrir colección
                            </Button>
                          )}
                          {cell.output.kind !== "error" && (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => copiarTexto(cell.id, cellOutJson)}
                              className="h-5 px-2 text-[11px]"
                            >
                              {copiadoKey === cell.id
                                ? "Copiado"
                                : cellOutRes?.tipo === "vacio"
                                  ? "Copiar"
                                  : "Copiar JSON"}
                            </Button>
                          )}
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            onClick={() => alternarColapsoSalida(cell.id)}
                            title={cell.collapsed ? "Expandir salida" : "Colapsar salida"}
                            aria-label={cell.collapsed ? "Expandir salida" : "Colapsar salida"}
                          >
                            <IjIcon
                              name="chevronDown"
                              className={cell.collapsed ? "-rotate-90" : undefined}
                            />
                          </Button>
                        </div>
                      </div>

                      {!cell.collapsed && (
                        <div className="p-2.5">
                          {cell.output.kind === "error" ? (
                            <div className="rounded border border-gdb-dangerborder bg-gdb-dangerbg px-3 py-2 font-jetbrains text-xs text-gdb-dangerfg">
                              {cell.output.message}
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              {cell.output.res.truncado && (
                                <div className="rounded border border-gdb-warn bg-gdb-warnbg px-3 py-1.5 text-xs text-gdb-warnfg">
                                  Resultado truncado a {cell.output.res.limiteAplicado ?? 100} documentos. Usa{" "}
                                  <code className="font-jetbrains">.limit(n)</code> para ajustar (máximo 5000).
                                </div>
                              )}
                              {cell.output.res.logs.length > 0 && (
                                <div className="rounded border border-gdb-sep bg-gdb-contrast p-2">
                                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gdb-fgdim">
                                    Salida (print / console)
                                  </div>
                                  <pre className="max-h-48 select-text overflow-auto whitespace-pre-wrap break-words font-jetbrains text-xs leading-relaxed text-gdb-fg">
                                    {cell.output.res.logs.join("\n")}
                                  </pre>
                                </div>
                              )}
                              {cell.output.res.tipo !== "vacio" ? (
                                <pre className="max-h-[320px] select-text overflow-auto whitespace-pre-wrap break-words font-jetbrains text-xs leading-relaxed text-gdb-fgstrong">
                                  <HighlightedLines text={cellOutJson} />
                                </pre>
                              ) : (
                                cell.output.res.logs.length === 0 && (
                                  <div className="text-xs text-gdb-muted">
                                    Script ejecutado sin valor de retorno ni salida de{" "}
                                    <code className="font-jetbrains">print()</code>.
                                  </div>
                                )
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            <div className="flex items-center justify-between pt-1">
              <Button
                size="sm"
                variant="outline"
                onClick={() => agregarCelda()}
                className="h-7 gap-1.5 text-xs"
              >
                <IjIcon name="add" />
                Agregar celda
              </Button>
              <span className="font-jetbrains text-[11px] text-gdb-muted">
                ⌘⏎ Ejecutar celda · ⇧⏎ Ejecutar y avanzar · Tab Indentar
              </span>
            </div>
          </div>
        </div>
      )}

      <SaveQueryDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        initialName=""
        initialSql={savePreviewSql}
        connectionId={activeConn?.name}
        profileId={activeConn?.profileId}
        database={activeDbName || activeConn?.database}
        mode={modo === "shell" ? "mongo-shell" : "mongo-consulta"}
        cells={modo === "shell" ? celdas.map((c) => ({ id: c.id, code: c.code })) : undefined}
        onSaved={(guardada: SavedQuery) => {
          setPrevSavedQueryId(guardada.id);
          dispatch({ type: "UPSERT_SAVED_QUERY", payload: guardada });
          dispatch({
            type: "SET_ACTIVE_SAVED_QUERY",
            payload: { id: guardada.id, sql: guardada.sql, name: guardada.name },
          });
        }}
      />
    </div>
  );
}

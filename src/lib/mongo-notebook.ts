import type { SavedMongoCell, SavedQuery } from "./types";

/**
 * Serializes a list of Mongo notebook cells into a flat JS preview/fallback string.
 * - Single non-empty cell: returns its trimmed code.
 * - Multiple non-empty cells: labels each with `// --- Celda N ---` and separates by blank lines.
 * - All empty: returns `""`.
 */
export function serializarCeldasComoTexto(cells: readonly SavedMongoCell[]): string {
  const nonEmpty = cells
    .map((cell, index) => ({ index: index + 1, code: cell.code.trim() }))
    .filter((entry) => entry.code.length > 0);

  if (nonEmpty.length === 0) return "";
  if (nonEmpty.length === 1) return nonEmpty[0].code;

  return nonEmpty
    .map((entry, idx) =>
      idx === 0 ? entry.code : `// --- Celda ${entry.index} ---\n${entry.code}`
    )
    .join("\n\n");
}

/**
 * Extracts notebook cells from a saved query, cloning existing cells or wrapping `sql`
 * into a single initial cell when no cells array is stored.
 */
export function celdasDesdeConsultaGuardada(
  q: Pick<SavedQuery, "sql" | "mode" | "cells">
): SavedMongoCell[] {
  if (q.cells && q.cells.length > 0) {
    return q.cells.map((c) => ({ id: c.id, code: c.code }));
  }
  return [{ id: "cell-1", code: q.sql }];
}

/**
 * Resolves the Mongo console mode ("consulta" vs "shell") for a saved query.
 */
export function modoMongoDeConsultaGuardada(
  q: Pick<SavedQuery, "mode" | "cells">
): "consulta" | "shell" {
  if (q.mode === "mongo-shell" || (q.cells && q.cells.length > 0)) {
    return "shell";
  }
  return "consulta";
}

/**
 * Returns a compact UI pill label for a saved query's mode, or `null` for plain SQL queries.
 */
export function etiquetaModoGuardado(
  q: Pick<SavedQuery, "mode" | "cells">
): string | null {
  if (q.mode === "mongo-shell") {
    const count = q.cells?.length ?? 0;
    return count > 1 ? `JS · ${count} celdas` : "JS Notebook";
  }
  if (q.mode === "mongo-consulta") {
    return "Consulta";
  }
  return null;
}

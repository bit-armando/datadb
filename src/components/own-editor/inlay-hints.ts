export interface InlayHint {
  offset: number;
  label: string;
}

export interface LineInlayHint {
  col: number;
  displayText: string;
  fullLabel: string;
  boxWidth: number;
  advanceWidth: number;
}

export const MAX_HINT_CHARS = 28;
export const HINT_PAD_X = 4;
export const HINT_BORDER_X = 2;
export const HINT_GAP = 5;

export function formatHintLabel(label: string): string {
  const display =
    label.length > MAX_HINT_CHARS
      ? `${label.slice(0, MAX_HINT_CHARS - 1)}…`
      : label;
  return `${display}:`;
}

export function groupHintsByLine(
  hints: readonly InlayHint[],
  positionAt: (offset: number) => { line: number; col: number },
  hintCharWidth: number
): Map<number, LineInlayHint[]> {
  const map = new Map<number, LineInlayHint[]>();
  for (const hint of hints) {
    const { line, col } = positionAt(hint.offset);
    const displayText = formatHintLabel(hint.label);
    const boxWidth =
      Math.ceil(displayText.length * hintCharWidth) +
      HINT_PAD_X * 2 +
      HINT_BORDER_X;
    const entry: LineInlayHint = {
      col,
      displayText,
      fullLabel: hint.label,
      boxWidth,
      advanceWidth: boxWidth + HINT_GAP,
    };
    const list = map.get(line);
    if (list) list.push(entry);
    else map.set(line, [entry]);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.col - b.col);
  }
  return map;
}

export function xOfColumn(
  col: number,
  charWidth: number,
  lineHints?: readonly LineInlayHint[]
): number {
  let x = col * charWidth;
  if (lineHints) {
    for (const h of lineHints) {
      if (h.col <= col) x += h.advanceWidth;
    }
  }
  return x;
}

export function xEndOfColumn(
  endCol: number,
  charWidth: number,
  lineHints?: readonly LineInlayHint[]
): number {
  let x = endCol * charWidth;
  if (lineHints) {
    for (const h of lineHints) {
      if (h.col < endCol) x += h.advanceWidth;
    }
  }
  return x;
}

export function columnFromX(
  x: number,
  lineLength: number,
  charWidth: number,
  lineHints?: readonly LineInlayHint[]
): number {
  let shifted = x;
  if (lineHints) {
    for (const h of lineHints) {
      const start = h.col * charWidth;
      if (shifted < start) break;
      if (shifted < start + h.advanceWidth) {
        return Math.min(h.col, lineLength);
      }
      shifted -= h.advanceWidth;
    }
  }
  return Math.max(0, Math.min(Math.round(shifted / charWidth), lineLength));
}

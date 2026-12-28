import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HINT_BORDER_X,
  HINT_GAP,
  HINT_PAD_X,
  MAX_HINT_CHARS,
  columnFromX,
  formatHintLabel,
  groupHintsByLine,
  xEndOfColumn,
  xOfColumn,
  type LineInlayHint,
} from "./inlay-hints";

function makeHint(col: number, advanceWidth: number): LineInlayHint {
  return {
    col,
    displayText: "col:",
    fullLabel: "col",
    boxWidth: advanceWidth - HINT_GAP,
    advanceWidth,
  };
}

test("formatHintLabel truncates labels longer than MAX_HINT_CHARS", () => {
  assert.equal(formatHintLabel("name"), "name:");
  const exact = "a".repeat(MAX_HINT_CHARS);
  assert.equal(formatHintLabel(exact), `${exact}:`);
  const over = "b".repeat(MAX_HINT_CHARS + 5);
  const formatted = formatHintLabel(over);
  assert.equal(formatted, `${"b".repeat(MAX_HINT_CHARS - 1)}…:`);
  assert.equal(formatted.length, MAX_HINT_CHARS + 1);
});

test("groupHintsByLine computes widths, groups by line, and sorts by col ascending", () => {
  const lineStarts = [0, 20];
  const positionAt = (offset: number) => {
    if (offset >= lineStarts[1]) return { line: 1, col: offset - lineStarts[1] };
    return { line: 0, col: offset };
  };
  const hintCharWidth = 6.5;
  const grouped = groupHintsByLine(
    [
      { offset: 12, label: "second" },
      { offset: 25, label: "other" },
      { offset: 4, label: "first" },
    ],
    positionAt,
    hintCharWidth
  );

  assert.equal(grouped.size, 2);
  const line0 = grouped.get(0)!;
  assert.equal(line0.length, 2);
  assert.equal(line0[0].col, 4);
  assert.equal(line0[0].displayText, "first:");
  assert.equal(line0[0].fullLabel, "first");
  assert.equal(
    line0[0].boxWidth,
    Math.ceil("first:".length * hintCharWidth) + HINT_PAD_X * 2 + HINT_BORDER_X
  );
  assert.equal(line0[0].advanceWidth, line0[0].boxWidth + HINT_GAP);
  assert.equal(line0[1].col, 12);

  const line1 = grouped.get(1)!;
  assert.equal(line1.length, 1);
  assert.equal(line1[0].col, 5);
});

test("xOfColumn and xEndOfColumn handle 0, 1, and multiple hints accurately", () => {
  const cw = 8;
  assert.equal(xOfColumn(5, cw), 40);
  assert.equal(xEndOfColumn(5, cw), 40);

  const one = [makeHint(4, 30)];
  assert.equal(xOfColumn(3, cw, one), 24);
  assert.equal(xOfColumn(4, cw, one), 32 + 30);
  assert.equal(xEndOfColumn(4, cw, one), 32);
  assert.equal(xEndOfColumn(5, cw, one), 40 + 30);

  const two = [makeHint(4, 30), makeHint(10, 50)];
  // Selection purely before first hint: [1, 4)
  assert.equal(xOfColumn(1, cw, two), 8);
  assert.equal(xEndOfColumn(4, cw, two), 32);
  // Selection spanning across first hint: [2, 6)
  assert.equal(xOfColumn(2, cw, two), 16);
  assert.equal(xEndOfColumn(6, cw, two), 48 + 30);
  // Selection purely between hints: [5, 10)
  assert.equal(xOfColumn(5, cw, two), 40 + 30);
  assert.equal(xEndOfColumn(10, cw, two), 80 + 30);
  // Selection spanning both hints: [4, 12)
  assert.equal(xOfColumn(4, cw, two), 32 + 30);
  assert.equal(xEndOfColumn(12, cw, two), 96 + 80);
});

test("columnFromX round-trips before, directly on, and after multiple hints", () => {
  const cw = 8;
  const lineLength = 20;
  const hints = [makeHint(4, 30), makeHint(10, 50)];

  // Round-trip every valid column
  for (let col = 0; col <= lineLength; col++) {
    const x = xOfColumn(col, cw, hints);
    assert.equal(columnFromX(x, lineLength, cw, hints), col, `round-trip failed for col=${col}`);
  }

  // Click directly inside first hint box -> snaps to hint col (4)
  assert.equal(columnFromX(4 * cw + 1, lineLength, cw, hints), 4);
  assert.equal(columnFromX(4 * cw + 29, lineLength, cw, hints), 4);

  // Click directly inside second hint box -> snaps to hint col (10)
  const secondStart = 10 * cw + 30;
  assert.equal(columnFromX(secondStart + 5, lineLength, cw, hints), 10);
  assert.equal(columnFromX(secondStart + 49, lineLength, cw, hints), 10);

  // Clamping out-of-bounds clicks
  assert.equal(columnFromX(-100, lineLength, cw, hints), 0);
  assert.equal(columnFromX(9999, lineLength, cw, hints), lineLength);
});

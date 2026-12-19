import { describe, expect, it } from 'vitest';
import {
  extendSqref,
  firstCellOf,
  hasRelativeRowReference,
  parseSqref,
  reanchorDerivedFormula,
  removeRowsFromSqref,
  replicatedRowsFor,
  rowAfterRemoval,
  shiftSubRange,
} from '../range-extension.js';

// ADR-0040 § "Extension rule for CF and DV `sqref` ranges", clause by clause.
// ROADMAP gate G5.
//
// The scenario throughout: a one-row @repeat block on template row 2 that
// expands to three output rows, so blockStart = blockEnd = 2 and delta = 2.

const BLOCK_START = 2;
const BLOCK_END = 2;
const DELTA = 2;

const ext = (ref: string, s = BLOCK_START, e = BLOCK_END, d = DELTA) => extendSqref(ref, s, e, d);

describe('parseSqref', () => {
  it('reads a single cell as a one-row span', () => {
    expect(parseSqref('A2')).toEqual([{ startRow: 2, endRow: 2, coversAllRows: false, raw: 'A2' }]);
  });

  it('reads a range and ignores its columns', () => {
    const [r] = parseSqref('A2:C5');
    expect(r).toMatchObject({ startRow: 2, endRow: 5, coversAllRows: false });
  });

  it('normalizes a reversed range', () => {
    expect(parseSqref('A5:A2')[0]).toMatchObject({ startRow: 2, endRow: 5 });
  });

  it('treats a whole-column reference as covering all rows', () => {
    expect(parseSqref('C:C')[0]!.coversAllRows).toBe(true);
    expect(parseSqref('$A:$A')[0]!.coversAllRows).toBe(true);
  });

  it("treats Excel's max-row idiom as covering all rows", () => {
    expect(parseSqref('A2:A1048576')[0]!.coversAllRows).toBe(true);
  });

  it('splits a multi-range sqref on whitespace (rule 4)', () => {
    expect(parseSqref('A2:A5 C2:C5').map((r) => r.raw)).toEqual(['A2:A5', 'C2:C5']);
  });

  it('marks an unparseable sub-range as covering all rows so callers skip it', () => {
    // ADR-0040 § "Error catalog": an unapplied extension is a silent no-op.
    expect(parseSqref('not-a-ref')[0]!.coversAllRows).toBe(true);
  });
});

describe('extendSqref — rule 1.1, fully contained ranges extend', () => {
  it('extends a single cell into a range', () => {
    expect(ext('A2')).toMatchObject({ ref: 'A2:A4', changed: true });
  });

  it('extends a range whose span equals the block', () => {
    expect(ext('A2:A2')).toMatchObject({ ref: 'A2:A4', changed: true });
  });

  it('extends a multi-column range, leaving columns alone (rule 2)', () => {
    expect(ext('A2:C2').ref).toBe('A2:C4');
  });

  it('extends a two-row block by its own delta', () => {
    // Template rows 2-3 (a 2-row record) expanding to 6 rows: delta = 4.
    expect(ext('A2:A3', 2, 3, 4).ref).toBe('A2:A7');
  });

  it('preserves absolute markers', () => {
    expect(ext('$A$2:$A$2').ref).toBe('$A$2:$A$4');
  });

  it('extends a whole-row reference contained in the block', () => {
    expect(ext('2:2').ref).toBe('2:4');
  });
});

describe('extendSqref — rule 1.2, everything else is left as authored', () => {
  it('leaves a range entirely above the block', () => {
    expect(ext('A1:A1')).toMatchObject({ ref: 'A1:A1', changed: false });
  });

  it('leaves a range entirely below the block', () => {
    // The row it points at moves, but ADR-0036 row 1 makes non-shifting the
    // documented stance for anchors; extension is the only rewrite in scope.
    expect(ext('A4:A4')).toMatchObject({ ref: 'A4:A4', changed: false });
  });

  it('leaves a range that overlaps the block only partly, and flags it', () => {
    const r = ext('A1:A2');
    expect(r.ref).toBe('A1:A2');
    expect(r.changed).toBe(false);
    expect(r.partialOverlap).toBe(true);
  });

  it('flags an overlap that starts inside the block and runs past it', () => {
    expect(ext('A2:A9').partialOverlap).toBe(true);
  });

  it('does not flag a range that never touches the block', () => {
    expect(ext('A7:A9').partialOverlap).toBe(false);
  });
});

describe('extendSqref — rule 3, references that already cover everything', () => {
  it('leaves a whole-column reference alone', () => {
    expect(ext('C:C')).toMatchObject({ ref: 'C:C', changed: false });
  });

  it("leaves Excel's max-row idiom alone", () => {
    expect(ext('A2:A1048576')).toMatchObject({ changed: false });
  });
});

describe('extendSqref — rule 4, multi-range sqref is processed per sub-range', () => {
  it('extends the contained sub-ranges and leaves the rest', () => {
    const r = ext('A2:A2 C2:C2 E9:E9');
    expect(r.ref).toBe('A2:A4 C2:C4 E9:E9');
    expect(r.changed).toBe(true);
  });

  it('mixes a whole-column sub-range in without disturbing it', () => {
    expect(ext('A2 D:D').ref).toBe('A2:A4 D:D');
  });
});

describe('extendSqref — degenerate inputs are no-ops, never throws', () => {
  it('returns the input when delta is zero', () => {
    expect(ext('A2:A2', 2, 2, 0)).toMatchObject({ ref: 'A2:A2', changed: false });
  });

  it('returns the input when delta is negative', () => {
    expect(ext('A2:A2', 2, 2, -3).changed).toBe(false);
  });

  it('handles an empty sqref', () => {
    expect(ext('')).toMatchObject({ ref: '', changed: false });
  });

  it('leaves an unparseable sqref untouched', () => {
    expect(ext('garbage')).toMatchObject({ ref: 'garbage', changed: false });
  });
});

describe('replicatedRowsFor — ExcelJS models data validations per cell', () => {
  it('lists the rows an expansion added, for a one-row block', () => {
    expect(replicatedRowsFor(2, 2, 2, 2)).toEqual([3, 4]);
  });

  it('steps by the template row count for a multi-row record', () => {
    // Template rows 2-3, expanding to 6 output rows (3 records): delta = 4.
    // A validation on template row 2 recurs on 4 and 6; one on row 3 on 5 and 7.
    expect(replicatedRowsFor(2, 2, 3, 4)).toEqual([4, 6]);
    expect(replicatedRowsFor(3, 2, 3, 4)).toEqual([5, 7]);
  });

  it('does not replicate a validation outside the block', () => {
    expect(replicatedRowsFor(1, 2, 2, 2)).toEqual([]);
    expect(replicatedRowsFor(9, 2, 2, 2)).toEqual([]);
  });

  it('returns nothing when the block did not grow', () => {
    expect(replicatedRowsFor(2, 2, 2, 0)).toEqual([]);
  });
});

// #124 — directive rows deleted above a range. Not part of the ADR-0040
// extension rule: the rows are removed before any block renders.
describe('removeRowsFromSqref (#124)', () => {
  it.each([
    ['A2:A2', [1], 'A1:A1'],
    ['A2', [1], 'A1'],
    ['$A$4:$B$6', [1, 2], '$A$2:$B$4'],
    ['A1:A1', [2], 'A1:A1'], // above the removed row
    ['A1:A5', [3], 'A1:A4'], // spans it — shrinks
    ['A1:A3', [1], 'A1:A2'], // starts on it
    ['A1:A3', [3], 'A1:A2'], // ends on it
    ['A2:A2', [2], ''], // lies on it — dropped
    ['A2:A3', [2, 3], ''],
    ['A2:A2 C5:C6', [2], 'C4:C5'], // per sub-range
    ['A5:A2', [1], 'A4:A1'], // reversed endpoints keep their order
    ['D:D', [1], 'D:D'], // whole column
    ['A2:A1048576', [1], 'A2:A1048576'], // runs to the last row
    ['A2:A2', [], 'A2:A2'],
  ])('%s minus rows %j -> %j', (sqref, removed, expected) => {
    expect(removeRowsFromSqref(sqref, removed)).toBe(expected);
  });
});

describe('shiftSubRange (#124)', () => {
  it('moves a cell and a range down and up', () => {
    expect(shiftSubRange('A3', 2)).toBe('A5');
    expect(shiftSubRange('A3:B4', 2)).toBe('A5:B6');
    expect(shiftSubRange('A3:B4', -2)).toBe('A1:B2');
  });

  it('keeps `$` markers and the order the endpoints were written in', () => {
    expect(shiftSubRange('$A$3:B$4', 3)).toBe('$A$6:B$7');
    expect(shiftSubRange('B4:A3', 1)).toBe('B5:A4');
  });

  it('returns a reference with no rows to move as it was', () => {
    expect(shiftSubRange('A3:B4', 0)).toBe('A3:B4');
    expect(shiftSubRange('C:C', 2)).toBe('C:C');
    expect(shiftSubRange('A2:A1048576', 2)).toBe('A2:A1048576');
    expect(shiftSubRange('not a range', 2)).toBe('not a range');
  });
});

describe('rowAfterRemoval (#124)', () => {
  it('moves a row up by the removed rows above it', () => {
    expect(rowAfterRemoval(5, [1, 3])).toBe(3);
    expect(rowAfterRemoval(2, [5])).toBe(2);
    expect(rowAfterRemoval(4, [])).toBe(4);
  });

  it('returns null for a removed row', () => {
    expect(rowAfterRemoval(3, [1, 3])).toBeNull();
  });
});

describe('hasRelativeRowReference (#124)', () => {
  it.each([
    'B2>100',
    '$B2>100',
    'A2="Alpha"',
    'AND($A2<>"", B$1>0, C3=1)',
    'Sheet1!B2>0',
    "'My Sheet'!$B2>0",
    'SUM(B2:B5)>0',
    'SUM(2:2)>0',
    'COUNTIF($A:$A, A2)>1',
  ])('%s names a relative row', (formula) => {
    expect(hasRelativeRowReference(formula)).toBe(true);
  });

  it.each([
    'TRUE',
    '100',
    '"A,B"',
    '"see B2"',
    '$D$1="on"',
    'B$1>0',
    '$F$1:$F$5',
    'SUM($B$2:$B$5)>0',
    'COUNTIF($A:$A, "x")>1',
    'LOG10(100)>1',
    'ATAN2(1, 1)>0',
    '1E5>0',
    'SUM($2:$2)>0',
  ])('%s does not', (formula) => {
    expect(hasRelativeRowReference(formula)).toBe(false);
  });
});

describe('firstCellOf (#145)', () => {
  it.each([
    ['A2', 'A2'],
    ['$B$2:$C$5', 'B2'],
    ['C5:B2', 'B2'],
    ['B2:C5 A1', 'B2'],
  ])('%s starts at %s', (sqref, cell) => {
    expect(firstCellOf(sqref)).toBe(cell);
  });

  it.each(['A:A', '2:2', '', 'not a range'])('%s has no first cell', (sqref) => {
    expect(firstCellOf(sqref)).toBeUndefined();
  });
});

describe('reanchorDerivedFormula (#145)', () => {
  it.each([
    ['NOT(ISERROR(SEARCH("Al",A2)))', 'NOT(ISERROR(SEARCH("Al",A1)))'],
    ['NOT(ISERROR(SEARCH("A2 ""B2""",A2)))', 'NOT(ISERROR(SEARCH("A2 ""B2""",A1)))'],
    [
      'AND(TODAY()-ROUNDDOWN(A2,0)>=1,ROUNDDOWN(a2,0)<7)',
      'AND(TODAY()-ROUNDDOWN(A1,0)>=1,ROUNDDOWN(A1,0)<7)',
    ],
    ['LEN(TRIM(A2))=0', 'LEN(TRIM(A1))=0'],
  ])('moves %s to the new first cell', (formula, moved) => {
    expect(reanchorDerivedFormula(formula, 'A2', 'A1')).toBe(moved);
  });

  it.each([
    'NOT(ISERROR(SEARCH("Al",B2)))',
    'NOT(ISERROR(SEARCH("Al",$A$2)))',
    'NOT(ISERROR(SEARCH("Al",$A2)))',
    'NOT(ISERROR(SEARCH(A2,A3)))',
    'COUNTIF(A2:A5,A2)>1',
    'Sheet1!A2>0',
    'TODAY()>0',
    '"A2"="x"',
  ])('does not take %s for a derived formula', (formula) => {
    expect(reanchorDerivedFormula(formula, 'A2', 'A1')).toBeUndefined();
  });
});

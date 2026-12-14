import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { convertJson } from '../index.js';

/**
 * Issue #124, the stacked-block half — conditional formatting (CF) and
 * data validation (DV) ranges of a block that an earlier block moved.
 *
 * A block that grows moves the blocks below it in its columns. The cells
 * move; CF / DV coordinates do not. The range written for a lower block
 * stayed on its template address, which by then held a record of the
 * block above, and the ADR-0040 extension compared it with the lower
 * block's new rows and no longer found it inside the block.
 *
 * ADR-0040 amendment 2026-12-14: on a sheet with several blocks, a range
 * that belongs to a block goes where the block goes.
 */

type Ranges = {
  conditionalFormattings: { ref: string; rules: { formulae?: string[] }[] }[];
  dataValidations: { model: Record<string, { formulae?: unknown[] }> };
};

/** A rule and a validation that both carry `tag`, and name no relative row. */
function mark(sheet: ExcelJS.Worksheet, ref: string, tag: string) {
  sheet.addConditionalFormatting({
    ref,
    rules: [
      {
        type: 'expression',
        formulae: [`$Z$1="${tag}"`],
        style: { font: { bold: true } },
      } as ExcelJS.ConditionalFormattingRule,
    ],
  });
  if (!ref.includes(':') && !ref.includes(' ')) {
    sheet.getCell(ref).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${tag}"`] };
  }
}

async function render(
  build: (sheet: ExcelJS.Worksheet) => void,
  counts: Record<string, number>,
  config: Record<string, string> = {},
) {
  const template = new ExcelJS.Workbook();
  build(template.addWorksheet('Report'));
  if (Object.keys(config).length > 0) {
    const sheet = template.addWorksheet('__render__');
    Object.entries(config).forEach(([key, value], i) => {
      sheet.getCell(i + 1, 1).value = key;
      sheet.getCell(i + 1, 2).value = value;
    });
  }
  const names = ['A', 'B', 'C', 'D'];
  const [file] = await convertJson((await template.xlsx.writeBuffer()) as ArrayBuffer, {
    version: 'xl3-source-json/0.1',
    sources: {
      default: {
        headers: ['Kind', 'Name'],
        rows: Object.entries(counts).flatMap(([kind, count]) =>
          names.slice(0, count).map((name) => [kind, name]),
        ),
      },
    },
  });
  const output = new ExcelJS.Workbook();
  const data = file!.data;
  await output.xlsx.load(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
  );
  const sheet = output.getWorksheet('Report')!;
  const ranges = sheet as unknown as Ranges;
  const cf: Record<string, string[]> = {};
  for (const group of ranges.conditionalFormattings) {
    for (const rule of group.rules) {
      const tag = /"(.*)"/.exec(String(rule.formulae?.[0]))?.[1] ?? String(rule.formulae?.[0]);
      (cf[tag] ??= []).push(group.ref);
    }
  }
  const dv: Record<string, string[]> = {};
  for (const [address, validation] of Object.entries(ranges.dataValidations.model)) {
    const tag = String(validation.formulae?.[0]).replace(/"/g, '');
    (dv[tag] ??= []).push(address);
  }
  for (const list of [...Object.values(cf), ...Object.values(dv)]) list.sort();
  const values: Record<string, unknown> = {};
  sheet.eachRow((row) =>
    row.eachCell((cell) => {
      if (cell.value !== null) values[cell.address] = cell.value;
    }),
  );
  return { cf, dv, values };
}

const cells = (col: string, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => `${col}${from + i}`);

/**
 * `tags.length` single-row blocks stacked in column A, each under its own
 * `@filter` row and followed by a separator, then a footer:
 *
 *   @block rows · [ @filter · "<tag> {{ [Name] }}" · "sep <tag>" ]… · FOOTER
 *
 * With the directive rows gone, block i (from 0) sits on row 2i + 1.
 */
function stacked(tags: readonly string[], reverse = false) {
  return (s: ExcelJS.Worksheet) => {
    const declarations = tags.map((_, i) => {
      const row = tags.length + 3 * i + 2;
      return `{{ @block A${row}:A${row} }}`;
    });
    if (reverse) declarations.reverse();
    declarations.forEach((text, i) => (s.getCell(i + 1, 1).value = text));
    tags.forEach((tag, i) => {
      const filterRow = tags.length + 3 * i + 1;
      s.getCell(filterRow, 1).value = `{{ @filter [Kind] = "${tag}" }}`;
      s.getCell(filterRow + 1, 1).value = `${tag} {{ [Name] }}`;
      s.getCell(filterRow + 2, 1).value = `sep ${tag}`;
      mark(s, `A${filterRow + 1}`, tag);
    });
    s.getCell(tags.length * 4 + 1, 1).value = 'FOOTER';
  };
}

/** Where each block of `stacked` starts once the blocks above it rendered. */
function starts(counts: readonly number[]) {
  let moved = 0;
  return counts.map((count, i) => {
    const start = 2 * i + 1 + moved;
    moved += count - 1;
    return start;
  });
}

describe('#124 CF / DV ranges follow a block that an earlier block moved', () => {
  it('reproduces the issue: second block, three records', async () => {
    const out = await render(
      (s) => {
        s.getCell('A1').value = '{{ @block A3:A3 }}';
        s.getCell('A2').value = '{{ @block A5:A5 }}';
        s.getCell('A3').value = '{{ [Name] }}';
        s.getCell('A4').value = 'Separator';
        s.getCell('A5').value = '{{ [Name] }}';
        mark(s, 'A5', 'second');
      },
      { any: 3 },
    );
    expect(out.values).toEqual({
      A1: 'A',
      A2: 'B',
      A3: 'C',
      A4: 'Separator',
      A5: 'A',
      A6: 'B',
      A7: 'C',
    });
    expect(out.cf).toEqual({ second: ['A5:A7'] });
    expect(out.dv).toEqual({ second: ['A5', 'A6', 'A7'] });
  });

  const tags = ['one', 'two', 'three'] as const;
  const combos = [0, 1, 2, 3].flatMap((a) =>
    [0, 1, 2, 3].flatMap((b) => [0, 1, 2, 3].map((c) => [a, b, c] as const)),
  );
  for (const reverse of [false, true]) {
    it.each(combos)(
      `three stacked blocks, reverse=${reverse}: %i / %i / %i records`,
      async (...counts) => {
        const out = await render(stacked(tags, reverse), {
          one: counts[0],
          two: counts[1],
          three: counts[2],
        });
        const start = starts(counts);
        const cf: Record<string, string[]> = {};
        const dv: Record<string, string[]> = {};
        tags.forEach((tag, i) => {
          const count = counts[i]!;
          if (count === 0) return; // the block is gone, and its ranges with it
          cf[tag] = [count === 1 ? `A${start[i]}` : `A${start[i]}:A${start[i]! + count - 1}`];
          dv[tag] = cells('A', start[i]!, count).sort();
          // The range is on this block's own records.
          for (const address of dv[tag]) expect(out.values[address]).toMatch(`${tag} `);
        });
        expect(out.cf).toEqual(cf);
        expect(out.dv).toEqual(dv);
      },
    );
  }

  it('extends each sub-range of a multi-range rule with its own block', async () => {
    const out = await render(
      (s) => {
        stacked(['one', 'two'])(s);
        // Template rows 4 and 7 hold the two data rows.
        mark(s, 'A4 A7', 'both');
      },
      { one: 3, two: 2 },
    );
    expect(out.cf).toEqual({ one: ['A1:A3'], two: ['A5:A6'], both: ['A1:A3 A5:A6'] });
  });

  it('leaves a range that is in no block where the template put it', async () => {
    const out = await render(
      (s) => {
        stacked(['one', 'two'])(s);
        mark(s, 'A5', 'separator'); // "sep one", below the first block
        mark(s, 'A9', 'footer'); // FOOTER, below both
        mark(s, 'A7:A8', 'partial'); // second data row and its separator
      },
      { one: 3, two: 3 },
    );
    expect(out.values).toMatchObject({ A4: 'sep one', A5: 'two A', A7: 'two C', A9: 'FOOTER' });
    // Ranges outside every block do not follow the cells (ADR-0036 row 1):
    // they keep the address they have once the directive rows are gone.
    expect(out.cf).toMatchObject({
      one: ['A1:A3'],
      two: ['A5:A7'],
      separator: ['A2'],
      footer: ['A5'],
      partial: ['A3:A4'],
    });
    // A validation that stays keeps its cell; the block's validation takes
    // the cells that are free.
    expect(out.dv).toEqual({
      one: ['A1', 'A3'],
      separator: ['A2'],
      footer: ['A5'],
      two: ['A6', 'A7'],
    });
  });

  it('moves a range with a block of two template rows', async () => {
    const out = await render(
      (s) => {
        s.getCell('A1').value = '{{ @block A4:A4 }}';
        s.getCell('A2').value = '{{ @block A6:B7 }}';
        s.getCell('A3').value = '{{ @filter [Kind] = "one" }}';
        s.getCell('A4').value = 'one {{ [Name] }}';
        s.getCell('A5').value = '{{ @filter [Kind] = "two" }}';
        s.getCell('A6').value = 'two {{ [Name] }}';
        s.getCell('B7').value = 'detail {{ [Name] }}';
        mark(s, 'A4', 'one');
        mark(s, 'A6', 'head');
        mark(s, 'B7', 'detail');
        mark(s, 'A6:B7', 'whole');
      },
      { one: 3, two: 2 },
    );
    expect(out.values).toMatchObject({ A3: 'one C', A4: 'two A', B5: 'detail A', B7: 'detail B' });
    expect(out.cf).toEqual({
      one: ['A1:A3'],
      head: ['A4:A6'],
      detail: ['B5:B7'],
      whole: ['A4:B7'],
    });
    expect(out.dv).toEqual({
      one: ['A1', 'A2', 'A3'],
      head: ['A4', 'A6'],
      detail: ['B5', 'B7'],
    });
  });

  it('moves a lower block that shares only some columns, not a disjoint one', async () => {
    const out = await render(
      (s) => {
        s.getCell('A1').value = '{{ @block A5:B5 }}';
        s.getCell('A2').value = '{{ @block B7:C7 }}';
        s.getCell('A3').value = '{{ @block E7:E7 }}';
        s.getCell('A4').value = '{{ @filter [Kind] = "one" }}';
        s.getCell('A5').value = 'one {{ [Name] }}';
        s.getCell('B5').value = '{{ [Kind] }}';
        s.getCell('B6').value = '{{ @filter [Kind] = "two" }}';
        s.getCell('E6').value = '{{ @filter [Kind] = "side" }}';
        s.getCell('B7').value = 'two {{ [Name] }}';
        s.getCell('C7').value = '{{ [Kind] }}';
        s.getCell('E7').value = 'side {{ [Name] }}';
        mark(s, 'A5', 'one');
        mark(s, 'C7', 'two');
        mark(s, 'E7', 'side');
      },
      { one: 3, two: 2, side: 2 },
    );
    expect(out.values).toMatchObject({ A3: 'one C', B4: 'two A', B5: 'two B', E2: 'side A' });
    expect(out.cf).toEqual({ one: ['A1:A3'], two: ['C4:C5'], side: ['E2:E3'] });
    expect(out.dv).toEqual({
      one: ['A1', 'A2', 'A3'],
      two: ['C4', 'C5'],
      side: ['E2', 'E3'],
    });
  });

  // ExcelJS holds a validation per cell, so a validation written as one
  // range across blocks cannot be told from one written cell by cell. When
  // the same validation runs on from a removed block onto a cell outside
  // every block, it is one that reaches past the block, and its cells on
  // the block's rows stay: removing them would leave a hole in the range.
  it.each([
    ['A:A', 0, 3],
    ['A:A', 0, 0],
    ['A:A', 3, 0],
    ['A4:A8', 0, 3],
    ['A4:A8', 3, 0],
  ])('keeps a validation over %s whole when a block is removed (%i / %i)', async (range, a, b) => {
    const run = (one: number, two: number) =>
      render(
        (s) => {
          s.getCell('A1').value = '{{ @block A4:A4 }}';
          s.getCell('A2').value = '{{ @block A7:A7 }}';
          s.getCell('A3').value = '{{ @filter [Kind] = "one" }}';
          s.getCell('A4').value = 'one {{ [Name] }}';
          s.getCell('A5').value = 'sep';
          s.getCell('A6').value = '{{ @filter [Kind] = "two" }}';
          s.getCell('A7').value = 'two {{ [Name] }}';
          s.getCell('A8').value = 'FOOTER';
          const [from, to] = range === 'A:A' ? [1, 12] : [4, 8];
          for (let row = from; row <= to; row++) {
            s.getCell(row, 1).dataValidation = {
              type: 'list',
              allowBlank: true,
              formulae: ['"x,y"'],
            };
          }
        },
        { one, two },
      );
    const rows = (await run(a, b)).dv['x,y']!.map((address) => Number(address.slice(1)));
    // No cell the validation covered with one record in each block is
    // left out: that is A1:A8 for the column, and A1:A4 for the range (a
    // range in no block does not follow its footer down, ADR-0036).
    const last = range === 'A:A' ? 8 : 4;
    for (let row = 1; row <= last; row++) expect([row, rows.includes(row)]).toEqual([row, true]);
    if (range !== 'A:A') expect(Math.max(...rows)).toBe(4);
  });

  it('removes a validation that ends with its removed block', async () => {
    const out = await render(
      (s) => {
        stacked(['one', 'two'])(s);
        // The same list on the first block's row and on the second block's
        // row, but not on the separator between them.
        for (const row of [4, 7]) {
          s.getCell(row, 1).dataValidation = {
            type: 'list',
            allowBlank: true,
            formulae: ['"same"'],
          };
        }
      },
      { one: 0, two: 2 },
    );
    expect(out.values).toMatchObject({ A1: 'sep one', A2: 'two A', A3: 'two B' });
    expect(out.dv).toEqual({ same: ['A2', 'A3'] });
  });

  it('moves the range of a horizontal block, without extending it', async () => {
    const out = await render(
      (s) => {
        s.getCell('A1').value = 'one {{ [Name] }}';
        s.getCell('A2').value = 'Separator';
        s.getCell('A3').value = '{{ @repeat right }}';
        s.getCell('A4').value = 'right {{ [Name] }}';
        mark(s, 'A1', 'one');
        mark(s, 'A4', 'right');
      },
      { any: 3 },
    );
    expect(out.values).toEqual({
      A1: 'one A',
      A2: 'one B',
      A3: 'one C',
      A4: 'Separator',
      A5: 'right A',
      B5: 'right B',
      C5: 'right C',
    });
    expect(out.cf).toEqual({ one: ['A1:A3'], right: ['A5'] });
    expect(out.dv).toEqual({ one: ['A1', 'A2', 'A3'], right: ['A5'] });
  });

  // A rule formula is anchored to the first cell of its range and is never
  // rewritten (ADR-0046). On a moved range each cell would test a row above
  // or below the one it was written for, so such a rule stays as authored.
  it('leaves a rule that names a relative row as authored when its block moved', async () => {
    const build = (s: ExcelJS.Worksheet) => {
      s.getCell('A1').value = '{{ [Name] }}';
      s.getCell('A2').value = 'Separator';
      s.getCell('A3').value = '{{ [Name] }}';
      // Declared below the blocks, so that no row above them is removed
      // and each rule is on its block's row to begin with.
      s.getCell('A5').value = '{{ @block A1:A1 }}';
      s.getCell('A6').value = '{{ @block A3:A3 }}';
      for (const row of [1, 3]) {
        s.addConditionalFormatting({
          ref: `A${row}`,
          rules: [
            {
              type: 'expression',
              formulae: [`LEN(A${row})=1`],
              style: { font: { bold: true } },
            } as ExcelJS.ConditionalFormattingRule,
          ],
        });
        s.getCell(`A${row}`).dataValidation = {
          type: 'custom',
          allowBlank: true,
          formulae: [`A${row}<>""`],
        };
      }
    };
    const out = await render(build, { any: 3 });
    expect(out.values).toMatchObject({ A3: 'C', A4: 'Separator', A5: 'A', A7: 'C' });
    // The first block did not move: extended in place, as on a sheet with
    // one block. The second block moved: its rule is left alone.
    expect(out.cf).toEqual({ 'LEN(A1)=1': ['A1:A3'], 'LEN(A3)=1': ['A3'] });
    expect(out.dv['A1<>']).toEqual(['A1', 'A2']);
    expect(out.dv['A3<>']).toEqual(['A3']);
  });
});

import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { convert, preview, validateSource } from '../index.js';

/**
 * A date-formatted source cell whose number is outside the JavaScript Date
 * range, such as an epoch-millisecond timestamp under a date format. ExcelJS
 * reads it as an Invalid Date.
 *
 * The date must never reach the output (#181). But the source is read
 * whole, before anything is evaluated, so rejecting the cell while reading
 * failed every conversion and preview of that file, including templates
 * that never read the column. The check belongs where the value is used.
 */
async function source(serial = 1_700_000_000_000) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  sheet.addRows([
    ['Name', 'Stamp', 'Keep'],
    ['Alpha', serial, 'yes'],
    ['Beta', 46_000, 'no'],
  ]);
  sheet.getColumn(2).numFmt = 'yyyy-mm-dd';
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

async function template(rows: string[][]) {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Report').addRows(rows);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

async function cells(rows: string[][], data: ArrayBuffer) {
  const [file] = await convert(await template(rows), data, { engine: 'js' });
  const xml = await (
    await JSZip.loadAsync(file!.data)
  )
    .file('xl/worksheets/sheet1.xml')!
    .async('string');
  expect(xml).not.toMatch(/<v>(?:NaN|-?Infinity)<\/v>/);
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer as ArrayBuffer);
  const values: Record<string, unknown> = {};
  output.worksheets[0]!.eachRow((row) =>
    row.eachCell((cell) => {
      values[cell.address] = cell.value;
    }),
  );
  return values;
}

const outOfRange = { code: 'xl3/eval/type-mismatch' };

describe('a source date outside the supported range', () => {
  it('does not fail a conversion that never reads the column', async () => {
    expect(await cells([['{{ [Name] }}']], await source())).toEqual({ A1: 'Alpha', A2: 'Beta' });
  });

  it('does not fail a preview or a full validation of that source', async () => {
    const data = await source();
    const tpl = await template([['{{ [Name] }}']]);
    const result = await preview(tpl, data, { engine: 'js' });
    expect(result.files[0]!.sheets).toEqual([{ name: 'Report', rowCount: 2 }]);
    expect((await validateSource(tpl, data, { depth: 'full' })).ok).toBe(true);
  });

  it('does not fail when a filter removes the record before the cell is used', async () => {
    const out = await cells([['{{ @filter [Keep] = "no" }}'], ['{{ [Stamp] }}']], await source());
    expect(out).toEqual({ A1: new Date(Date.UTC(2025, 11, 9)) });
  });

  it.each([
    ['a cell', [['{{ [Stamp] }}']]],
    ['text', [['{{ "on " & [Stamp] }}']]],
    ['a date function', [['{{ YEAR([Stamp]) }}']]],
    ['TEXT with a date format', [['{{ TEXT([Stamp], "yyyy-mm-dd") }}']]],
    ['TEXT with another format', [['{{ TEXT([Stamp], "yyyy") }}']]],
    ['a comparison of two dates', [['{{ IF([Stamp] > DATE(2020, 1, 1), "new", "old") }}']]],
    ['a comparison with text', [['{{ IF([Stamp] = "x", "same", "other") }}']]],
    ['a filter', [['{{ @filter [Stamp] > DATE(2020, 1, 1) }}'], ['{{ [Name] }}']]],
    ['a sort', [['{{ @sort [Stamp] }}'], ['{{ [Name] }}']]],
    ['a group', [['{{ @group [Stamp] }}'], ['{{ [Name] }}']]],
    ['a lookup key', [['{{ XLOOKUP([Stamp], default[Stamp], default[Name], "none") }}']]],
  ])('still rejects the date when %s uses it', async (_name, rows) => {
    await expect(cells(rows, await source())).rejects.toMatchObject(outOfRange);
  });

  it('reads a date inside the range as before', async () => {
    const out = await cells([['{{ [Stamp] }}']], await source(46_001));
    expect(out).toEqual({
      A1: new Date(Date.UTC(2025, 11, 10)),
      A2: new Date(Date.UTC(2025, 11, 9)),
    });
  });
});

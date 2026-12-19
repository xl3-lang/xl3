import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { headerName } from '../header-name.js';
import { convert, convertJson, validateSource, validateSourceJson } from '../index.js';

/**
 * #158: ADR-0041's 2026-05-22 amendment names a source column from its
 * header cell with each run of line ends (Excel's Alt+Enter) replaced by
 * one space, then trimmed: header `"단위:\n원"` is the column `단위: 원`.
 * The readers and validation only trimmed, so `{{ [단위: 원] }}` raised
 * unknown-column, and `"A\nB"` / `"A B"` passed as two different headers.
 */

describe('#158 headerName', () => {
  it.each([
    ['단위:\n원', '단위: 원'],
    ['a\r\nb', 'a b'],
    ['a\rb', 'a b'],
    ['a\n\nb', 'a b'],
    ['a\r\n\r\nb', 'a b'],
    ['a\n\r\nb', 'a b'],
    ['\na\n', 'a'],
    [' a \n b ', 'a   b'], // spaces next to a line end are not collapsed
    ['a  b', 'a  b'],
    ['\r\n\n', ''],
  ])('%j names %j', (raw, expected) => {
    expect(headerName(raw)).toBe(expected);
  });
});

type HeaderCell = ExcelJS.CellValue;

/** A template that reads one column by its normalized name. */
async function template(column = '단위: 원'): Promise<ArrayBuffer> {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Report').getCell('A1').value = `{{ [${column}] }}`;
  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}

async function xlsxSource(headers: HeaderCell[], rows: unknown[][]): Promise<ArrayBuffer> {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Raw');
  headers.forEach((h, i) => (sheet.getRow(1).getCell(i + 1).value = h));
  rows.forEach((row, r) =>
    row.forEach((v, i) => (sheet.getRow(r + 2).getCell(i + 1).value = v as ExcelJS.CellValue)),
  );
  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}

const json = (headers: string[], rows: unknown[][]) => ({
  version: 'xl3-source-json/0.1' as const,
  sources: { default: { headers, rows } },
});

async function firstColumn(files: { data: Uint8Array }[]): Promise<unknown[]> {
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(files[0]!.data.buffer as ArrayBuffer);
  const values: unknown[] = [];
  output.getWorksheet('Report')!.eachRow((row) => values.push(row.getCell(1).value));
  return values;
}

describe('#158 a header with line ends names its column with spaces', () => {
  it.each([
    ['LF', '단위:\n원'],
    ['CRLF', '단위:\r\n원'],
    ['CR', '단위:\r원'],
    ['consecutive', '단위:\n\n원'],
    ['surrounding', '\n단위:\n원\n'],
  ])('%s, from XLSX and JSON', async (_label, header) => {
    const t = await template();
    expect(await firstColumn(await convert(t, await xlsxSource([header], [[123]])))).toEqual([123]);
    expect(await firstColumn(await convertJson(t, json([header], [[123]])))).toEqual([123]);
    for (const report of [
      await validateSource(t, await xlsxSource([header], [[123]]), { depth: 'full' }),
      await validateSourceJson(t, json([header], [[123]]), { depth: 'full' }),
      await validateSourceJson(t, json([header], [[123]])),
    ]) {
      expect(report).toMatchObject({ ok: true });
    }
  });

  it('from a rich-text header cell', async () => {
    const header = { richText: [{ text: '단위:' }, { text: '\n원', font: { bold: true } }] };
    const files = await convert(await template(), await xlsxSource([header], [[123]]));
    expect(await firstColumn(files)).toEqual([123]);
  });

  it('from a formula header cell with a cached text', async () => {
    const header = { formula: '"단위:"&CHAR(10)&"원"', result: '단위:\n원' };
    const files = await convert(await template(), await xlsxSource([header], [[123]]));
    expect(await firstColumn(files)).toEqual([123]);
  });
});

describe('#158 names are checked after normalization', () => {
  it('"A\\nB" and "A B" are one name twice', async () => {
    const t = await template('A B');
    await expect(convertJson(t, json(['A\nB', 'A B'], [[1, 2]]))).rejects.toMatchObject({
      message: expect.stringContaining('duplicate header "A B"'),
    });
    const report = await validateSourceJson(t, json(['A\nB', 'A B'], [[1, 2]]));
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).toContain('xl3/source/duplicate-name');
    const xlsx = await validateSource(t, await xlsxSource(['A\nB', 'A B'], [[1, 2]]));
    expect(xlsx.ok).toBe(false);
    expect(JSON.stringify(xlsx)).toContain('xl3/source/duplicate-name');
  });

  it('a header of only line ends is empty', async () => {
    const t = await template('A');
    await expect(convertJson(t, json(['A', '\r\n\n'], [[1, 2]]))).rejects.toMatchObject({
      message: expect.stringContaining('empty header'),
    });
    const report = await validateSourceJson(t, json(['A', '\r\n\n'], [[1, 2]]));
    expect(JSON.stringify(report)).toContain('xl3/source/missing-header');
  });

  it('a reserved name split by a line end is still reserved', async () => {
    await expect(
      convertJson(await template('A'), json(['A', '\n__rownum\n'], [[1, 2]])),
    ).rejects.toMatchObject({ message: expect.stringContaining('reserved internal name') });
  });
});

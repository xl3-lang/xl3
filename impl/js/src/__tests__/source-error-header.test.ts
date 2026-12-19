import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convert, preview, validateSource } from '../index.js';

// #162: an error header cell inside an explicit source_table range reads
// as empty (ADR-0017), so it is a missing header, not a column named
// "[object Object]".

async function templateBuffer(): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('__config__').addRow(['source_table', 'A1:B']);
  workbook.addWorksheet('Report').getCell('A1').value = '{{ COUNT() }}';
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

async function sourceBuffer(header: ExcelJS.CellValue): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Raw').addRows([
    [header, 'B'],
    ['x', 10],
  ]);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

describe('an error header in an explicit source_table range', () => {
  it.each([
    ['a static error', { error: '#N/A' }],
    ['a cached formula error', { formula: 'NA()', result: { error: '#N/A' } }],
    ['an empty cell (control)', null],
  ] as [string, ExcelJS.CellValue][])('rejects %s as a missing header', async (_label, header) => {
    const template = await templateBuffer();
    const source = await sourceBuffer(header);

    const validation = await validateSource(template, source, { depth: 'full' });
    expect(validation.ok).toBe(false);
    expect(validation.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'xl3/source/missing-header' }),
    );
    await expect(preview(template, source, { engine: 'js' })).rejects.toMatchObject({
      code: 'xl3/source/missing-header',
    });
    await expect(convert(template, source, { engine: 'js' })).rejects.toMatchObject({
      code: 'xl3/source/missing-header',
    });
  });

  it('still reads a text header', async () => {
    const template = await templateBuffer();
    const source = await sourceBuffer('A');
    expect((await validateSource(template, source, { depth: 'full' })).ok).toBe(true);
    expect((await preview(template, source, { engine: 'js' })).sources[0]?.headers).toEqual([
      'A',
      'B',
    ]);
    const [file] = await convert(template, source, { engine: 'js' });
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(file!.data.buffer);
    expect(output.worksheets[0]!.getCell('A1').value).toBe(1);
  });
});

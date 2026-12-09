import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';
import type { TemplateMeta, Xl3SourceJson } from '../types.js';

const records = [
  ['Alpha', 1],
  ['Beta', 2],
  ['Gamma', 3],
];

function template(mode: TemplateMeta['formula_mode']): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  if (mode) workbook.addWorksheet('__config__').addRow(['formula_mode', mode]);
  const sheet = workbook.addWorksheet('Report');
  sheet.getCell('A1').value = '{{ @block A3:C4 }}';
  sheet.getCell('A2').value = 'Header';
  sheet.getCell('A3').value = '{{ [Name] }}';
  sheet.getCell('B3').value = '{{ [Amount] }}';
  sheet.getCell('C3').value = { formula: 'B3*2' };
  sheet.getCell('A4').value = 'Detail';
  sheet.getCell('C4').value = { formula: 'B3*0.1' };
  sheet.getCell('A5').value = 'Total';
  sheet.getCell('B5').value = { formula: 'SUM(B3:B4)' };
  // This row used to be outside the inferred marker span. Widening the
  // repeated span must not stop evaluation of cells outside its columns.
  sheet.getCell('E4').value = '{{ "Side" }}';
  sheet.getCell('F4').value = '{{ COUNT() }}';
  return workbook;
}

async function render(workbook: ExcelJS.Workbook, count: number): Promise<ExcelJS.Worksheet> {
  const source: Xl3SourceJson = {
    version: 'xl3-source-json/0.1',
    sources: { default: { headers: ['Name', 'Amount'], rows: records.slice(0, count) } },
  };
  const [file] = await convertJson(await workbook.xlsx.writeBuffer(), source, { engine: 'js' });
  expect(file).toBeDefined();
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(
    file!.data.buffer.slice(file!.data.byteOffset, file!.data.byteOffset + file!.data.byteLength),
  );
  return output.getWorksheet('Report')!;
}

function expectRecordLayout(sheet: ExcelJS.Worksheet, count: number): void {
  expect(sheet.getCell('A1').value).toBe('Header');
  for (let i = 0; i < count; i++) {
    const row = 2 + 2 * i;
    expect(sheet.getCell(row, 1).value).toBe(records[i]![0]);
    expect(sheet.getCell(row, 2).value).toBe(records[i]![1]);
    expect(sheet.getCell(row + 1, 1).value).toBe('Detail');
  }
  const footerRow = 2 + 2 * count;
  expect(sheet.getCell(footerRow, 1).value).toBe('Total');
  expect(sheet.getCell(footerRow, 3).value).toBeNull();
  for (let row = footerRow + 1; row <= footerRow + 3; row++) {
    for (let col = 1; col <= 3; col++) expect(sheet.getCell(row, col).value).toBeNull();
  }
  expect(sheet.getCell('E3').value).toBe('Side');
  expect(sheet.getCell('F3').value).toBe(count);
  expect(sheet.getCell('E5').value).toBeNull();
}

describe('explicit record geometry with native formulas (#169 / #112)', () => {
  it.each([1, 3])(
    'adjusts formulas using the full two-row record for %i records',
    async (count) => {
      const sheet = await render(template('adjust'), count);
      expectRecordLayout(sheet, count);
      for (let i = 0; i < count; i++) {
        const row = 2 + 2 * i;
        expect(sheet.getCell(row, 3).formula).toBe(`B${row}*2`);
        expect(sheet.getCell(row + 1, 3).formula).toBe(`B${row}*0.1`);
      }
      expect(sheet.getCell(2 + 2 * count, 2).formula).toBe(`SUM(B2:B${1 + 2 * count})`);
    },
  );

  describe.each([undefined, 'preserve'] as const)('formula mode %s', (mode) => {
    it.each([0, 1, 3])(
      'uses the full rectangle for %i records without adjusting formulas',
      async (count) => {
        const sheet = await render(template(mode), count);
        expectRecordLayout(sheet, count);
        for (let i = 0; i < count; i++) {
          const row = 2 + 2 * i;
          expect(sheet.getCell(row, 3).formula).toBe('B3*2');
          expect(sheet.getCell(row + 1, 3).formula).toBe('B3*0.1');
        }
        expect(sheet.getCell(2 + 2 * count, 2).formula).toBe('SUM(B3:B4)');
      },
    );
  });

  it('includes a leading static row and a trailing styled row around the marker row', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('__config__').addRow(['formula_mode', 'adjust']);
    const templateSheet = workbook.addWorksheet('Report');
    templateSheet.getCell('A1').value = '{{ @block A3:C5 }}';
    templateSheet.getCell('A2').value = 'Header';
    templateSheet.getCell('A3').value = 'Record';
    templateSheet.getCell('A4').value = '{{ [Name] }}';
    templateSheet.getCell('B4').value = '{{ [Amount] }}';
    templateSheet.getCell('C4').value = { formula: 'B4*2' };
    templateSheet.getRow(5).height = 24;
    templateSheet.getCell('B5').numFmt = '0.00';
    templateSheet.getCell('A6').value = 'Total';
    templateSheet.getCell('B6').value = { formula: 'SUM(B3:B5)' };
    const sheet = await render(workbook, 3);
    for (let i = 0; i < 3; i++) {
      const row = 2 + 3 * i;
      expect(sheet.getCell(row, 1).value).toBe('Record');
      expect(sheet.getCell(row + 1, 1).value).toBe(records[i]![0]);
      expect(sheet.getCell(row + 1, 3).formula).toBe(`B${row + 1}*2`);
      expect(sheet.getRow(row + 2).height).toBe(24);
      expect(sheet.getCell(row + 2, 2).value).toBeNull();
      expect(sheet.getCell(row + 2, 2).numFmt).toBe('0.00');
    }
    expect(sheet.getCell('A11').value).toBe('Total');
    expect(sheet.getCell('B11').formula).toBe('SUM(B2:B10)');
  });
});

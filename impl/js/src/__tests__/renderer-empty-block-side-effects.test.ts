import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

async function render(build: (sheet: ExcelJS.Worksheet) => void, rows: [string, string, number][]) {
  const template = new ExcelJS.Workbook();
  build(template.addWorksheet('Report'));
  const [file] = await convertJson(
    (await template.xlsx.writeBuffer()) as ArrayBuffer,
    {
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Kind', 'Name', 'Amount'], rows } },
    },
    { engine: 'js' },
  );
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return output.getWorksheet('Report')!;
}

const values = (sheet: ExcelJS.Worksheet) => {
  const out: Record<string, unknown> = {};
  sheet.eachRow((row) =>
    row.eachCell((cell) => {
      if (cell.value !== null) out[cell.address] = cell.value;
    }),
  );
  return out;
};

describe('removing several empty blocks at once', () => {
  // A row's height and outline level belong to the whole row. A block that
  // moves up brings its own when it has any; when it has none it must not
  // erase those of a block beside it that rendered on the same rows.
  it('keeps the row height and outline level of a block beside the moved one', async () => {
    const sheet = await render(
      (s) => {
        s.getCell('A1').value = '{{ @block A3:B3 }}';
        s.getCell('B1').value = '{{ @block A5:B5 }}';
        s.getCell('C1').value = '{{ @block A8:B8 }}';
        s.getCell('D1').value = '{{ @block D3:E3 }}';
        s.getCell('A2').value = '{{ @filter [Kind] = "x" }}';
        s.getCell('D2').value = '{{ @filter [Kind] = "z" }}';
        s.getCell('A3').value = 'x {{ [Name] }}';
        s.getCell('D3').value = 'z {{ [Name] }}';
        s.getRow(3).height = 30;
        s.getRow(3).outlineLevel = 1;
        s.getCell('A4').value = '{{ @filter [Kind] = "w" }}';
        s.getCell('A5').value = 'w {{ [Name] }}';
        s.getCell('A6').value = 'note1';
        s.getCell('A7').value = 'note2';
        s.getCell('A8').value = 'y {{ [Name] }}';
      },
      [
        ['z', 'z0', 0],
        ['z', 'z1', 1],
        ['z', 'z2', 2],
        ['z', 'z3', 3],
        ['q', 'q0', 0],
      ],
    );
    expect(values(sheet)).toMatchObject({ A1: 'note1', A3: 'y z0', D1: 'z z0', D4: 'z z3' });
    for (const row of [1, 2, 3, 4]) {
      expect([row, sheet.getRow(row).height, sheet.getRow(row).outlineLevel]).toEqual([row, 30, 1]);
    }
  });
});

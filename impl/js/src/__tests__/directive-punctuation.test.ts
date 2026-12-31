import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

async function render(rows: string[][]) {
  const template = new ExcelJS.Workbook();
  template.addWorksheet('Report').addRows(rows);
  const [file] = await convertJson(
    await template.xlsx.writeBuffer(),
    {
      version: 'xl3-source-json/0.1',
      sources: {
        default: {
          headers: ['Name,Code', 'Customer', 'Amount)USD'],
          rows: [
            ['A', 'East', 5],
            ['B', 'East', 7],
            ['A', 'West', 3],
          ],
        },
      },
    },
    { engine: 'js' },
  );
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return output
    .getWorksheet('Report')!
    .getSheetValues()
    .slice(1)
    .map((row) => (row as ExcelJS.CellValue[]).slice(1));
}

describe('#187 punctuation in directive column names', () => {
  it('groups non-adjacent rows by the single [Name,Code] column', async () => {
    const rows = await render([
      ['{{ @group [Name,Code] }}'],
      ['{{ [Name,Code] }}', '{{ [Customer] }}'],
      ['Count', '{{ @subtotal COUNT() }}'],
    ]);
    expect(rows).toEqual([
      ['A', 'East'],
      ['A', 'West'],
      ['Count', 2],
      ['B', 'East'],
      ['Count', 1],
    ]);
  });

  it('closes SUM after the column, keeping the ) in its name', async () => {
    const rows = await render([
      ['{{ @group [Customer] }}'],
      ['{{ [Customer] }}', '{{ [Amount)USD] }}'],
      ['Total', '{{ @subtotal SUM([Amount)USD]) }}'],
    ]);
    expect(rows).toEqual([
      ['East', 5],
      ['East', 7],
      ['Total', 12],
      ['West', 3],
      ['Total', 3],
    ]);
  });

  it('splits on the comma between two keys and preserves their nesting order', async () => {
    const rows = await render([
      ['{{ @group [Name,Code], [Customer] }}'],
      ['{{ [Name,Code] }}', '{{ [Customer] }}'],
      ['Customer', '{{ @subtotal COUNT() }}'],
      ['Name', '{{ @subtotal COUNT() }}'],
    ]);
    expect(rows).toEqual([
      ['A', 'East'],
      ['Customer', 1],
      ['A', 'West'],
      ['Customer', 1],
      ['Name', 2],
      ['B', 'East'],
      ['Customer', 1],
      ['Name', 1],
    ]);
  });

  it.each(['[Name,Code', '[Name,Code], Customer', '[Name,Code] [Customer]'])(
    'rejects malformed group keys %s',
    async (keys) => {
      await expect(render([[`{{ @group ${keys} }}`], ['{{ [Customer] }}']])).rejects.toMatchObject({
        code: 'xl3/directive/invalid-syntax',
      });
    },
  );

  it.each(['SUM([Amount)USD]', 'SUM([Amount)USD]))', 'SUM([Amount)USD]) + COUNT()'])(
    'rejects malformed subtotal %s',
    async (aggregate) => {
      await expect(
        render([
          ['{{ @group [Customer] }}'],
          ['{{ [Customer] }}'],
          [`{{ @subtotal ${aggregate} }}`],
        ]),
      ).rejects.toMatchObject({ code: 'xl3/subtotal/bad-aggregate' });
    },
  );
});

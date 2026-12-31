import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

async function renderSheet(rows: string[][], amountColumn = 'Amount)USD') {
  const template = new ExcelJS.Workbook();
  template.addWorksheet('Report').addRows(rows);
  const [file] = await convertJson(
    await template.xlsx.writeBuffer(),
    {
      version: 'xl3-source-json/0.1',
      sources: {
        default: {
          headers: ['Name,Code', 'Customer', amountColumn],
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
  return output.getWorksheet('Report')!;
}

async function render(rows: string[][]) {
  const sheet = await renderSheet(rows);
  return sheet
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

  it.each(['Amount)USD', 'Amount', 'Amount ) (USD, net)'])(
    'writes numeric subtotals with whitespace before the call for [%s]',
    async (column) => {
      const sheet = await renderSheet(
        [
          ['{{ @group [Customer] }}'],
          ['{{ [Customer] }}', `{{ [${column}] }}`, '{{ [Name,Code] }}'],
          ['Total', `{{ @subtotal SUM ([${column}]) }}`, '{{ @subtotal COUNT () }}'],
        ],
        column,
      );
      for (const [address, expected] of [
        ['B3', 12],
        ['B5', 3],
        ['C3', 2],
        ['C5', 1],
      ] as const) {
        const cell = sheet.getCell(address);
        expect(cell.value).toBe(expected);
        expect(cell.type).toBe(ExcelJS.ValueType.Number);
      }
    },
  );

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

  it.each([
    '[Name,Code',
    '[Name,Code], Customer',
    '[Name,Code] [Customer]',
    ',[Name,Code]',
    '[Name,Code],',
    '[Name,Code], , [Customer]',
    '[Customer],, [Amount)USD]',
  ])('rejects malformed group keys %s', async (keys) => {
    await expect(render([[`{{ @group ${keys} }}`], ['{{ [Customer] }}']])).rejects.toMatchObject({
      code: 'xl3/directive/invalid-syntax',
    });
  });

  it.each(['@group', '@group , ,'])('reports a missing key for %s', async (directive) => {
    await expect(render([[`{{ ${directive} }}`], ['{{ [Customer] }}']])).rejects.toMatchObject({
      code: 'xl3/group/missing-key',
    });
  });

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

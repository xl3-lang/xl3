import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';
import type { Xl3SourceJson } from '../types.js';

const records = [
  ['A', 10],
  ['B', 20],
  ['C', 30],
];
const layouts = [
  { name: 'same', upper: ['A', 'B'], lower: ['A', 'B'], overlaps: true },
  { name: 'partial right', upper: ['A', 'B'], lower: ['B', 'C'], overlaps: true },
  { name: 'partial left', upper: ['B', 'C'], lower: ['A', 'B'], overlaps: true },
  { name: 'disjoint', upper: ['A', 'B'], lower: ['D', 'E'], overlaps: false },
] as const;

async function output(template: ExcelJS.Workbook, upperCount: number, lowerCount: number) {
  const source: Xl3SourceJson = {
    version: 'xl3-source-json/0.1',
    sources: {
      default: {
        headers: ['Kind', 'Name', 'Amount'],
        rows: [
          ...records.slice(0, upperCount).map((row) => ['upper', ...row]),
          ...records.slice(0, lowerCount).map((row) => ['lower', ...row]),
        ],
      },
    },
  };
  const [file] = await convertJson(await template.xlsx.writeBuffer(), source, { engine: 'js' });
  const result = new ExcelJS.Workbook();
  await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return result.getWorksheet('Report')!;
}

function workbook() {
  return new ExcelJS.Workbook();
}

describe('stacked block ownership (#166, #167)', () => {
  for (const layout of layouts)
    for (const reverse of [false, true]) {
      it.each([0, 1, 2, 3].flatMap((upper) => [0, 1, 2, 3].map((lower) => [upper, lower])))(
        `${layout.name}, reverse=${reverse}: upper=%i, lower=%i`,
        async (upperCount, lowerCount) => {
          const template = workbook();
          const sheet = template.addWorksheet('Report');
          const [u1, u2] = layout.upper;
          const [l1, l2] = layout.lower;
          const declarations = [`{{ @block ${u1}4:${u2}4 }}`, `{{ @block ${l1}8:${l2}8 }}`];
          if (reverse) declarations.reverse();
          sheet.getCell('A1').value = declarations[0]!;
          sheet.getCell('A2').value = declarations[1]!;
          sheet.getCell(`${u1}3`).value = '{{ @filter [Kind] = "upper" }}';
          sheet.getCell(`${l1}7`).value = '{{ @filter [Kind] = "lower" }}';
          sheet.getCell(`${u1}4`).value = 'upper {{ [Name] }}';
          sheet.getCell(`${u2}4`).value = '{{ [Amount] }}';
          sheet.getCell(`${l1}8`).value = 'lower {{ [Name] }}';
          sheet.getCell(`${l2}8`).value = '{{ [Amount] }}';
          sheet.getCell(`${l2}8`).numFmt = '#,##0.00';
          sheet.getCell(`${l1}9`).value = 'FOOTER';
          sheet.getCell('Z4').value = 'SIDE';
          sheet.getCell('Z4').font = { bold: true };
          const rendered = await output(template, upperCount, lowerCount);
          const lowerStart = 4 + (layout.overlaps ? upperCount - 1 : 0);
          for (let i = 0; i < upperCount; i++) {
            expect(rendered.getCell(`${u1}${1 + i}`).value).toBe(`upper ${records[i]![0]}`);
            expect(rendered.getCell(`${u2}${1 + i}`).value).toBe(records[i]![1]);
          }
          for (let i = 0; i < lowerCount; i++) {
            expect(rendered.getCell(`${l1}${lowerStart + i}`).value).toBe(
              `lower ${records[i]![0]}`,
            );
            expect(rendered.getCell(`${l2}${lowerStart + i}`).value).toBe(records[i]![1]);
            expect(rendered.getCell(`${l2}${lowerStart + i}`).numFmt).toBe('#,##0.00');
          }
          expect(rendered.getCell(`${l1}${lowerStart + lowerCount}`).value).toBe('FOOTER');
          expect(rendered.getCell('Z1').value).toBe('SIDE');
          expect(rendered.getCell('Z1').font.bold).toBe(true);
          const labels: string[] = [];
          rendered.eachRow((row) =>
            row.eachCell((cell) => {
              if (typeof cell.value === 'string') {
                expect(cell.value).not.toContain('{{');
                if (/^(upper|lower) /.test(cell.value)) labels.push(cell.value);
              }
            }),
          );
          expect(labels).toHaveLength(upperCount + lowerCount);
        },
      );
    }

  it.each([0, 1, 2, 3])(
    'moves a chain of partially overlapping two-row blocks for %i records',
    async (count) => {
      const template = new ExcelJS.Workbook();
      const sheet = template.addWorksheet('Report');
      sheet.getCell('A1').value = '{{ @block C12:D13 }}';
      sheet.getCell('A2').value = '{{ @block B8:C9 }}';
      sheet.getCell('A3').value = '{{ @block A4:B5 }}';
      for (const [name, row, left, right] of [
        ['first', 4, 'A', 'B'],
        ['second', 8, 'B', 'C'],
        ['third', 12, 'C', 'D'],
      ] as const) {
        sheet.getCell(`${left}${row}`).value = `${name} {{ [Name] }}`;
        sheet.getCell(`${right}${row}`).value = '{{ [Amount] }}';
        sheet.getCell(`${left}${row + 1}`).value = `${name} detail`;
        sheet.getCell(`${right}${row + 1}`).numFmt = '0.00';
        sheet.getRow(row + 1).height = 25;
      }
      sheet.mergeCells('C14:E14');
      sheet.getCell('C14').value = 'FOOTER';
      sheet.getCell('C14').font = { bold: true };
      sheet.getCell('Z12').value = 'SIDE';
      const [file] = await convertJson(
        await template.xlsx.writeBuffer(),
        {
          version: 'xl3-source-json/0.1',
          sources: { default: { headers: ['Name', 'Amount'], rows: records.slice(0, count) } },
        },
        { engine: 'js' },
      );
      const result = new ExcelJS.Workbook();
      await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
      const rendered = result.getWorksheet('Report')!;
      const delta = 2 * (count - 1);
      for (const [name, start, left, right] of [
        ['first', 1, 'A', 'B'],
        ['second', 5 + delta, 'B', 'C'],
        ['third', 9 + 2 * delta, 'C', 'D'],
      ] as const) {
        for (let i = 0; i < count; i++) {
          const row = start + i * 2;
          expect(rendered.getCell(`${left}${row}`).value).toBe(`${name} ${records[i]![0]}`);
          expect(rendered.getCell(`${right}${row}`).value).toBe(records[i]![1]);
          expect(rendered.getCell(`${left}${row + 1}`).value).toBe(`${name} detail`);
          expect(rendered.getCell(`${right}${row + 1}`).numFmt).toBe('0.00');
          expect(rendered.getRow(row + 1).height).toBe(25);
        }
      }
      const footer = 11 + 3 * delta;
      expect(rendered.model.merges).toContain(`C${footer}:E${footer}`);
      expect(rendered.getCell(`C${footer}`).value).toBe('FOOTER');
      expect(rendered.getCell(`C${footer}`).font.bold).toBe(true);
      expect(rendered.getCell('Z9').value).toBe('SIDE');
      rendered.eachRow((row) =>
        row.eachCell((cell) => {
          if (typeof cell.value === 'string') expect(cell.value).not.toContain('{{');
        }),
      );
    },
  );

  it('does not propagate a later overlap backward to an earlier disjoint block or side header', async () => {
    const template = new ExcelJS.Workbook();
    const sheet = template.addWorksheet('Report');
    sheet.getCell('A1').value = '{{ @block B10:C10 }}';
    sheet.getCell('A2').value = '{{ @block C6:D6 }}';
    sheet.getCell('A3').value = '{{ @block A4:B4 }}';
    for (const [row, left, right] of [
      [4, 'A', 'B'],
      [6, 'C', 'D'],
      [10, 'B', 'C'],
    ] as const) {
      sheet.getCell(`${left}${row}`).value = '{{ [Name] }}';
      sheet.getCell(`${right}${row}`).value = '{{ [Amount] }}';
    }
    sheet.getCell('D5').value = 'SIDE HEADER';
    const [file] = await convertJson(
      await template.xlsx.writeBuffer(),
      {
        version: 'xl3-source-json/0.1',
        sources: { default: { headers: ['Name', 'Amount'], rows: records.slice(0, 2) } },
      },
      { engine: 'js' },
    );
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
    const rendered = result.getWorksheet('Report')!;
    expect(rendered.getCell('D2').value).toBe('SIDE HEADER');
    expect(rendered.getCell('C3').value).toBe('A');
    expect(rendered.getCell('D4').value).toBe(20);
    expect(rendered.getCell('B9').value).toBe('A');
    expect(rendered.getCell('C10').value).toBe(20);
  });

  it.each(['value', 'style', 'merge', 'blank template'])(
    'rejects zero-row movement onto a stationary side %s',
    async (kind) => {
      const template = new ExcelJS.Workbook();
      const sheet = template.addWorksheet('Report');
      sheet.getCell('A1').value = '{{ @block A3:B3 }}';
      sheet.getCell('B1').value = '{{ @filter [Amount] > 100 }}';
      sheet.getCell('A2').value = '{{ @block B6:C6 }}';
      sheet.getCell('A3').value = '{{ [Name] }}';
      sheet.getCell('B3').value = '{{ [Amount] }}';
      sheet.getCell('B6').value = '{{ [Name] }}';
      sheet.getCell('C6').value = '{{ [Amount] }}';
      if (kind === 'value' || kind === 'blank template') sheet.getCell('C5').value = 'SIDE';
      if (kind === 'blank template') sheet.getCell('C6').value = null;
      if (kind === 'style') sheet.getCell('C5').font = { bold: true };
      if (kind === 'merge') sheet.mergeCells('C5:D5');
      await expect(
        convertJson(
          await template.xlsx.writeBuffer(),
          {
            version: 'xl3-source-json/0.1',
            sources: { default: { headers: ['Name', 'Amount'], rows: [['A', 10]] } },
          },
          { engine: 'js' },
        ),
      ).rejects.toMatchObject({ code: 'xl3/block/overlap' });
    },
  );
});

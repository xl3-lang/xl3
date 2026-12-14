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

describe('simultaneous empty-block deletion', () => {
  async function crossing(upper: number, middle: number, lower: number, reverse = false) {
    const template = workbook();
    const sheet = template.addWorksheet('Report');
    const blocks = [
      { name: 'upper', first: 4, last: 5, left: 'C', right: 'D' },
      { name: 'middle', first: 8, last: 9, left: 'A', right: 'B' },
      { name: 'lower', first: 12, last: 13, left: 'A', right: 'C' },
    ];
    const declarations = blocks.map((b) => `{{ @block ${b.left}${b.first}:${b.right}${b.last} }}`);
    if (reverse) declarations.reverse();
    declarations.forEach((value, i) => (sheet.getCell(1, i + 1).value = value));
    for (const b of blocks) {
      sheet.getCell(`${b.left}${b.first - 1}`).value = `{{ @filter [Kind] = "${b.name}" }}`;
      sheet.getCell(`${b.left}${b.first}`).value = `${b.name} {{ [Name] }}`;
      sheet.getCell(`${b.right}${b.first}`).value = '{{ [Amount] }}';
      sheet.getCell(`${b.left}${b.last}`).value = `${b.name} detail`;
      sheet.getCell(`${b.right}${b.last}`).numFmt = '0.00';
      sheet.getRow(b.last).height = 25;
      sheet.getRow(b.last).outlineLevel = 1;
    }
    sheet.mergeCells('C14:E15');
    sheet.getCell('C14').value = 'FOOTER';
    sheet.getCell('C14').font = { bold: true };
    sheet.getCell('Z12').value = 'SIDE';
    sheet.getCell('Z12').font = { italic: true };
    const source: Xl3SourceJson = {
      version: 'xl3-source-json/0.1',
      sources: {
        default: {
          headers: ['Kind', 'Name', 'Amount'],
          rows: [
            ...records.slice(0, upper).map((r) => ['upper', ...r]),
            ...records.slice(0, middle).map((r) => ['middle', ...r]),
            ...records.slice(0, lower).map((r) => ['lower', ...r]),
          ],
        },
      },
    };
    return { template, source };
  }

  for (const reverse of [false, true]) {
    it.each([0, 1, 2].flatMap((upper) => [0, 1, 2].map((lower) => [upper, lower])))(
      `removes the crossing middle block, reverse=${reverse}: upper=%i, lower=%i`,
      async (upper, lower) => {
        const { template, source } = await crossing(upper, 0, lower, reverse);
        const [file] = await convertJson(await template.xlsx.writeBuffer(), source, {
          engine: 'js',
        });
        const result = new ExcelJS.Workbook();
        await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
        const sheet = result.getWorksheet('Report')!;
        for (const [kind, count, start, left, right] of [
          ['upper', upper, 2, 'C', 'D'],
          ['lower', lower, 4 + 2 * upper, 'A', 'C'],
        ] as const) {
          for (let i = 0; i < count; i++) {
            const row = start + i * 2;
            expect(sheet.getCell(`${left}${row}`).value).toBe(`${kind} ${records[i]![0]}`);
            expect(sheet.getCell(`${right}${row}`).value).toBe(records[i]![1]);
            expect(sheet.getCell(`${left}${row + 1}`).value).toBe(`${kind} detail`);
            expect(sheet.getCell(`${right}${row + 1}`).numFmt).toBe('0.00');
            if (upper === 0 || lower === 0) {
              expect(sheet.getRow(row + 1).height).toBe(25);
              expect(sheet.getRow(row + 1).outlineLevel).toBe(1);
            }
          }
        }
        const footer = 4 + 2 * (upper + lower);
        expect(sheet.model.merges).toContain(`C${footer}:E${footer + 1}`);
        expect(sheet.getCell(`C${footer}`).value).toBe('FOOTER');
        expect(sheet.getCell(`C${footer}`).font.bold).toBe(true);
        expect(sheet.getCell('Z8').value).toBe('SIDE');
        expect(sheet.getCell('Z8').font.italic).toBe(true);
        sheet.eachRow((row) =>
          row.eachCell((cell) => {
            if (typeof cell.value === 'string') {
              expect(cell.value).not.toContain('{{');
              expect(cell.value).not.toContain('middle');
            }
          }),
        );
      },
    );
  }

  it.each(['value', 'style', 'merge'])(
    'rejects a surviving merged footer landing on a stationary %s',
    async (kind) => {
      const { template, source } = await crossing(0, 0, 0);
      const sheet = template.getWorksheet('Report')!;
      if (kind === 'value') sheet.getCell('E6').value = 'SIDE';
      if (kind === 'style') sheet.getCell('E6').font = { italic: true };
      if (kind === 'merge') sheet.mergeCells('E6:F6');
      await expect(
        convertJson(await template.xlsx.writeBuffer(), source, { engine: 'js' }),
      ).rejects.toMatchObject({ code: 'xl3/block/overlap' });
    },
  );

  it.each([1, 2])('retains a middle block with %i records between empty blocks', async (count) => {
    const { template, source } = await crossing(0, count, 0, true);
    const [file] = await convertJson(await template.xlsx.writeBuffer(), source, { engine: 'js' });
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
    const sheet = result.getWorksheet('Report')!;
    for (let i = 0; i < count; i++) {
      expect(sheet.getCell(`A${5 + 2 * i}`).value).toBe(`middle ${records[i]![0]}`);
      expect(sheet.getCell(`B${5 + 2 * i}`).value).toBe(records[i]![1]);
      expect(sheet.getCell(`A${6 + 2 * i}`).value).toBe('middle detail');
      expect(sheet.getCell(`B${6 + 2 * i}`).numFmt).toBe('0.00');
    }
    expect(sheet.getCell(`C${4 + 2 * count}`).value).toBe('FOOTER');
    expect(sheet.getCell('Z8').value).toBe('SIDE');
  });

  it.each(['value', 'style', 'merge'])(
    'reserves blank cells in a surviving block against stationary %s',
    async (kind) => {
      const { template, source } = await crossing(0, 0, 2);
      const sheet = template.getWorksheet('Report')!;
      sheet.getCell('C1').value = '{{ @block A12:E13 }}';
      sheet.unMergeCells('C14:E15');
      sheet.getCell('C14').value = null;
      sheet.getCell('C14').style = {};
      // E is blank in the template, but belongs to every rendered row.
      // E10 stays at E7 while the second record expands into E6:E7;
      // reserving only the original two-row height would miss this collision.
      if (kind === 'value') sheet.getCell('E10').value = 'SIDE';
      if (kind === 'style') sheet.getCell('E10').font = { italic: true };
      if (kind === 'merge') sheet.mergeCells('E10:F10');
      await expect(
        convertJson(await template.xlsx.writeBuffer(), source, { engine: 'js' }),
      ).rejects.toMatchObject({ code: 'xl3/block/overlap' });
    },
  );

  it('discards a deleted merged master and its slaves outside the block columns', async () => {
    const { template, source } = await crossing(0, 0, 0);
    const sheet = template.getWorksheet('Report')!;
    sheet.mergeCells('C4:F4');
    sheet.getCell('C4').value = 'DELETED';
    sheet.getCell('C5').value = '{{ [Name] }}';
    const [file] = await convertJson(await template.xlsx.writeBuffer(), source, { engine: 'js' });
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
    expect(result.getWorksheet('Report')!.model.merges).toEqual(['C4:E5']);
  });

  it('keeps expansion through an empty owner ahead of its final deletion', async () => {
    const template = workbook();
    const sheet = template.addWorksheet('Report');
    for (const [index, row, left, right, kind] of [
      [1, 4, 'A', 'B', 'upper'],
      [2, 7, 'B', 'C', 'middle'],
      [3, 10, 'C', 'D', 'lower'],
    ] as const) {
      sheet.getCell(1, index).value = `{{ @block ${left}${row}:${right}${row} }}`;
      sheet.getCell(`${left}${row - 1}`).value = `{{ @filter [Kind] = "${kind}" }}`;
      sheet.getCell(`${left}${row}`).value = `${kind} {{ [Name] }}`;
      sheet.getCell(`${right}${row}`).value = '{{ [Amount] }}';
    }
    sheet.getCell('D8').value = 'SIDE';
    const rendered = await output(template, 2, 1);
    expect(rendered.getCell('A2').value).toBe('upper A');
    expect(rendered.getCell('A3').value).toBe('upper B');
    expect(rendered.getCell('D5').value).toBe('SIDE');
    expect(rendered.getCell('C6').value).toBe('lower A');
    expect(rendered.getCell('D6').value).toBe(10);
  });

  it.each([2, 3])(
    'preserves a styled side cell through %i records before two deletions',
    async (count) => {
      const template = workbook();
      const sheet = template.addWorksheet('Report');
      for (const [index, row, left, right, kind] of [
        [1, 4, 'A', 'B', 'upper'],
        [2, 7, 'B', 'C', 'middle'],
        [3, 10, 'C', 'D', 'lower'],
      ] as const) {
        sheet.getCell(1, index).value = `{{ @block ${left}${row}:${right}${row} }}`;
        sheet.getCell(`${left}${row - 1}`).value = `{{ @filter [Kind] = "${kind}" }}`;
        sheet.getCell(`${left}${row}`).value = `${kind} {{ [Name] }}`;
        sheet.getCell(`${right}${row}`).value = '{{ [Amount] }}';
      }
      sheet.getCell('D8').font = { bold: true };
      sheet.mergeCells('C13:F13');
      sheet.getCell('C13').value = 'FOOTER';
      sheet.getCell('C13').numFmt = '0.00';
      const rendered = await output(template, count, 0);
      expect(rendered.getCell('D5').value).toBeNull();
      expect(rendered.getCell('D5').font.bold).toBe(true);
      expect(rendered.model.merges).toContain(`C${count + 6}:F${count + 6}`);
      expect(rendered.getCell(`C${count + 6}`).value).toBe('FOOTER');
      expect(rendered.getCell(`C${count + 6}`).numFmt).toBe('0.00');
    },
  );
});

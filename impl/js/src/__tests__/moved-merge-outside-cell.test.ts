import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

/**
 * #202: a footer merge that starts in a block column and reaches past the
 * block moves down with the block. When it landed on a cell beside the
 * block, restoring that cell wrote through the merge slave to its master,
 * so the footer value was replaced without an error.
 */

type Build = (sheet: ExcelJS.Worksheet) => void;

const RECORDS: [string, number][] = [
  ['A', 10],
  ['B', 20],
  ['C', 30],
];

async function render(build: Build, count: number): Promise<ExcelJS.Worksheet> {
  const template = new ExcelJS.Workbook();
  build(template.addWorksheet('Report'));
  const [file] = await convertJson(
    await template.xlsx.writeBuffer(),
    {
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Group', 'Amount'], rows: RECORDS.slice(0, count) } },
    },
    { engine: 'js' },
  );
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return output.getWorksheet('Report')!;
}

/** Every value in the sheet by address; a merge is listed once, at its master. */
function values(sheet: ExcelJS.Worksheet): Record<string, ExcelJS.CellValue> {
  const found: Record<string, ExcelJS.CellValue> = {};
  sheet.eachRow((row) =>
    row.eachCell((cell) => {
      if (cell.master.address === cell.address) found[cell.address] = cell.value;
    }),
  );
  return found;
}

function records(count: number, columns = ['A', 'B']): Record<string, ExcelJS.CellValue> {
  return Object.fromEntries(
    RECORDS.slice(0, count).flatMap(([group, amount], i) => [
      [`${columns[0]}${i + 1}`, group],
      [`${columns[1]}${i + 1}`, amount],
    ]),
  );
}

describe.each([false, true])(
  '#202 moved footer merge over an outside cell, @group: %s',
  (group) => {
    // A directive row is removed before the block expands, so the grouped
    // template sits one row lower and renders to the same addresses.
    const top = group ? 1 : 0;
    const block: Build = (sheet) => {
      if (group) sheet.getCell('A1').value = '{{ @group [Group] }}';
      sheet.getCell(`A${1 + top}`).value = '{{ [Group] }}';
      sheet.getCell(`B${1 + top}`).value = '{{ [Amount] }}';
      sheet.getCell(`B${2 + top}`).value = 999;
    };

    it.each([
      ['B2:D2', 'C4'],
      ['B2:D2', 'D4'],
      ['B2:D3', 'D5'],
    ])('footer %s, outside %s: kept until they meet, then rejected', async (footer, outside) => {
      const [, right, bottom] = /:([A-Z])(\d)/.exec(footer)!;
      const build: Build = (sheet) => {
        block(sheet);
        sheet.mergeCells(`B${2 + top}:${right}${Number(bottom) + top}`);
        sheet.getCell(`${outside[0]}${Number(outside[1]) + top}`).value = 'OUTSIDE';
      };
      for (const count of [0, 1, 2]) {
        const sheet = await render(build, count);
        expect(sheet.model.merges).toEqual([`B${count + 1}:${right}${Number(bottom) - 1 + count}`]);
        expect(values(sheet)).toEqual({
          ...records(count),
          [`B${count + 1}`]: 999,
          [outside]: 'OUTSIDE',
        });
      }
      await expect(render(build, 3)).rejects.toMatchObject({
        code: 'xl3/block/overlap',
        message: expect.stringContaining(`Report!B4 would overwrite outside cell ${outside}`),
      });
    });

    it('rejects a block cell that moves under a merge whose master is outside', async () => {
      const build: Build = (sheet) => {
        if (group) sheet.getCell('B1').value = '{{ @group [Group] }}';
        sheet.getCell(`B${1 + top}`).value = '{{ [Group] }}';
        sheet.getCell(`C${1 + top}`).value = '{{ [Amount] }}';
        sheet.getCell(`B${2 + top}`).value = 999;
        sheet.getCell(`A${4 + top}`).value = 'OUTSIDE';
        sheet.mergeCells(`A${4 + top}:B${4 + top}`);
      };
      for (const count of [0, 1, 2]) {
        const sheet = await render(build, count);
        expect(sheet.model.merges).toEqual(['A4:B4']);
        expect(values(sheet)).toEqual({
          ...records(count, ['B', 'C']),
          [`B${count + 1}`]: 999,
          A4: 'OUTSIDE',
        });
      }
      await expect(render(build, 3)).rejects.toMatchObject({ code: 'xl3/block/overlap' });
    });

    it('keeps an outside cell the footer passes without covering', async () => {
      const sheet = await render((s) => {
        block(s);
        s.mergeCells(`B${2 + top}:C${2 + top}`);
        s.getCell(`D${4 + top}`).value = 'OUTSIDE';
      }, 3);
      expect(sheet.model.merges).toEqual(['B4:C4']);
      expect(values(sheet)).toEqual({ ...records(3), B4: 999, D4: 'OUTSIDE' });
    });
  },
);

describe('#202 moved footer merge over an empty styled cell', () => {
  // With two or more empty blocks on the sheet, empty styled cells beside
  // the expanding block are restored too. Restoring one under the merge
  // cleared the footer value even though no cell beside it had a value.
  it.each(['none', 'cell', 'column'])('keeps the footer value, style: %s', async (style) => {
    const sheet = await render((s) => {
      for (const [left, right] of ['AB', 'FG', 'IJ']) {
        s.getCell(`${left}1`).value = `{{ @block ${left}3:${right}3 }}`;
        if (left !== 'A') s.getCell(`${left}2`).value = '{{ @filter [Amount] > 100 }}';
        s.getCell(`${left}3`).value = '{{ [Group] }}';
      }
      s.getCell('B3').value = '{{ [Amount] }}';
      s.getCell('B4').value = 999;
      s.mergeCells('B4:D4');
      // The row must exist for its cells to inherit the column's style.
      s.getCell('L6').value = 'SIDE';
      if (style === 'cell') s.getCell('C6').font = { bold: true };
      if (style === 'column') s.getColumn('C').numFmt = '0.00';
    }, 3);
    expect(sheet.model.merges).toEqual(['B4:D4']);
    expect(values(sheet)).toEqual({ ...records(3), B4: 999, L4: 'SIDE' });
  });
});

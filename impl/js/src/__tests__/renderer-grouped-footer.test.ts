import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

describe('grouped merged footer ownership (#168)', () => {
  for (const subtotal of [false, true])
    for (const columns of ['A:B', 'B:D', 'D:F']) {
      it.each([0, 1, 2, 3])(`subtotal=${subtotal}, merge=${columns}, records=%i`, async (count) => {
        const template = new ExcelJS.Workbook();
        const sheet = template.addWorksheet('Report');
        sheet.addRow(['{{ @group [Group] }}']);
        sheet.addRow(['{{ [Group] }}', '{{ [Amount] }}']);
        if (subtotal) sheet.addRow(['Subtotal', '{{ @subtotal SUM([Amount]) }}']);
        const templateFooter = subtotal ? 4 : 3;
        const [left, right] = columns.split(':');
        sheet.mergeCells(`${left}${templateFooter}:${right}${templateFooter}`);
        sheet.getCell(`${left}${templateFooter}`).value = 999;
        sheet.getCell(`${left}${templateFooter}`).font = { bold: true };
        const [file] = await convertJson(
          await template.xlsx.writeBuffer(),
          {
            version: 'xl3-source-json/0.1',
            sources: {
              default: {
                headers: ['Group', 'Amount'],
                rows: [
                  ['A', 10],
                  ['B', 20],
                  ['B', 30],
                ].slice(0, count),
              },
            },
          },
          { engine: 'js' },
        );
        const output = new ExcelJS.Workbook();
        await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
        const rendered = output.getWorksheet('Report')!;
        const totalRows = count + (subtotal ? Math.min(count, 2) : 0);
        const footer = left === 'D' ? templateFooter - 1 : totalRows + 1;
        const address = `${left}${footer}`;
        expect(rendered.model.merges).toContain(`${left}${footer}:${right}${footer}`);
        expect(rendered.getCell(address).value).toBe(999);
        expect(rendered.getCell(address).font.bold).toBe(true);
        const masters: string[] = [];
        rendered.eachRow((row) =>
          row.eachCell((cell) => {
            if (cell.value === 999 && cell.master.address === cell.address)
              masters.push(cell.address);
            if (typeof cell.value === 'string') expect(cell.value).not.toContain('{{');
          }),
        );
        expect(masters).toEqual([address]);
        const amounts: number[] = [];
        rendered.eachRow((row) => {
          if (['A', 'B'].includes(String(row.getCell(1).value)))
            amounts.push(Number(row.getCell(2).value));
        });
        expect(amounts).toEqual([10, 20, 30].slice(0, count));
      });
    }
});

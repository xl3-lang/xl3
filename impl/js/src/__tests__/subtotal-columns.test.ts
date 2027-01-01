import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { analyze, convertJson } from '../index.js';

describe('implicit block columns on @subtotal rows (#175)', () => {
  for (const label of ['A', 'D']) {
    it.each([1, 2, 3])(`label in ${label}, %i records`, async (count) => {
      const template = new ExcelJS.Workbook();
      const sheet = template.addWorksheet('Report');
      sheet.getCell('A1').value = '{{ @group [Group] }}';
      sheet.getCell('B2').value = '{{ [Group] }}';
      sheet.getCell('C2').value = '{{ [Amount] }}';
      sheet.getCell(`${label}3`).value = '{{ "Subtotal" }}';
      sheet.getCell(`${label}3`).font = { bold: true };
      sheet.getCell('C3').value = '{{ @subtotal SUM([Amount]) }}';
      sheet.getCell('F3').value = 'Side note';

      const buffer = await template.xlsx.writeBuffer();
      const model = await analyze(buffer);
      const rows = [
        ['A', 10],
        ['A', 20],
        ['B', 40],
      ].slice(0, count);
      const [file] = await convertJson(
        buffer,
        {
          version: 'xl3-source-json/0.1',
          sources: { default: { headers: ['Group', 'Amount'], rows } },
        },
        { engine: 'js' },
      );
      const output = new ExcelJS.Workbook();
      await output.xlsx.load(file.data as unknown as ExcelJS.Buffer);
      const report = output.getWorksheet('Report')!;
      const actual: unknown[][] = [];
      report.eachRow((row) => {
        actual.push([row.getCell(label).value, row.getCell('B').value, row.getCell('C').value]);
        expect(!!row.getCell(label).font?.bold).toBe(row.getCell('B').value === null);
      });
      const expected = rows.slice(0, 2).map((row) => [null, ...row]);
      expected.push(['Subtotal', null, count === 1 ? 10 : 30]);
      if (count === 3) expected.push([null, 'B', 40], ['Subtotal', null, 40]);
      expect(actual).toEqual(expected);
      expect(model.sheetTemplates[0].blocks[0]).toMatchObject({
        templateColStart: label === 'A' ? 1 : 2,
        templateColEnd: label === 'A' ? 3 : 4,
      });
      expect(report.getColumn('F').values.filter(Boolean)).toEqual(['Side note']);
    });
  }
});

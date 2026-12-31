import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { analyze, convertJson } from '../index.js';

async function template(rows: string[][]): Promise<ArrayBuffer> {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Report').addRows(rows);
  book.addWorksheet('__sources__').addRows([
    ['name', 'sheet'],
    ['Top', 'Top'],
    ['Bottom', 'Bottom'],
  ]);
  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}

describe('#176 @source and @join are scoped to the declared block', () => {
  const fields = ['{{ [Name] }}', '{{ [Amount] }}'];
  const top = '{{ @source Top }}';
  const bottom = '{{ @source Bottom }}';

  it.each(['blank gap', 'literal gap', 'same-row declarations'])(
    'renders stacked sources with %s',
    async (layout) => {
      const rows =
        layout === 'same-row declarations'
          ? [['{{ @block A2:B2 }}', top], fields, [], ['{{ @block A5:B5 }}', bottom], fields]
          : [
              ['{{ @block A3:B3 }}'],
              [top],
              fields,
              layout === 'literal gap' ? ['Separator'] : [],
              ['{{ @block A7:B7 }}'],
              [bottom],
              fields,
            ];
      const [file] = await convertJson(
        await template(rows),
        {
          version: 'xl3-source-json/0.1',
          sources: {
            default: { headers: ['Name'], rows: [['default']] },
            Top: { headers: ['Name', 'Amount'], rows: [['First', 10]] },
            Bottom: { headers: ['Name', 'Amount'], rows: [['Second', 20]] },
          },
        },
        { engine: 'js' },
      );
      const output = new ExcelJS.Workbook();
      await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
      const values: unknown[][] = [];
      output
        .getWorksheet('Report')!
        .eachRow((row) => values.push((row.values as unknown[]).slice(1)));
      const gap = layout === 'literal gap' ? [['Separator']] : [];
      expect(values).toEqual([['First', 10], ...gap, ['Second', 20]]);
    },
  );

  const join = '{{ @join Top on Top[Name] = default[Name] }}';

  it('attaches joins above side-by-side declarations by column', async () => {
    const parsed = await analyze(
      await template([
        [join],
        ['', '{{ @join Bottom on Bottom[Name] = default[Name] }}'],
        ['{{ @block A4:A4 }}', '{{ @block B4:B4 }}'],
        ['{{ [Name] }}', '{{ [Name] }}'],
      ]),
    );
    expect(parsed.sheetTemplates[0]!.blocks.map((b) => b.join?.joinedSource)).toEqual([
      'Top',
      'Bottom',
    ]);
  });

  it('counts a merged source cell once', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Report');
    sheet.addRows([['{{ @block A3:B3 }}'], ['{{ @source default }}'], fields]);
    sheet.mergeCells('A2:B2');

    const parsed = await analyze((await book.xlsx.writeBuffer()) as ArrayBuffer);
    expect(parsed.sheetTemplates[0]!.blocks[0]!.directives).toHaveLength(1);
  });

  it.each([top, join])('rejects two copies of %s in one explicit block', async (directive) => {
    const input = await template([['{{ @block A3:B3 }}'], [directive, directive], fields]);
    await expect(analyze(input)).rejects.toMatchObject({ code: 'xl3/directive/invalid-syntax' });
  });

  it.each([top, join])('still rejects repeated %s in implicit mode', async (directive) => {
    for (const dataRow of [fields, []]) {
      const input = await template([[directive], [directive], dataRow]);
      await expect(analyze(input)).rejects.toMatchObject({ code: 'xl3/directive/invalid-syntax' });
    }
  });
});

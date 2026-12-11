import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { analyzeModel, convert, convertJson, previewJson, writeConfigSheet } from '../index.js';
import { normalizeTemplate } from '../normalizer.js';
import { evalCell } from '../template-eval.js';

async function groupedTemplate(column: string, target: 'file' | 'sheet', bracketed = false) {
  const workbook = new ExcelJS.Workbook();
  const expression = bracketed ? `[${column}]` : column;
  writeConfigSheet(workbook, {
    name: '',
    description: '',
    source_sheet: '',
    match_pattern: '',
    output_file_pattern: target === 'file' ? `{{ ${expression} }}.xlsx` : 'out.xlsx',
  });
  workbook
    .addWorksheet(target === 'sheet' ? `{{ ${expression} }}` : 'Report')
    .addRows([[`{{ [${column}] }}`, '{{ [Amount] }}']]);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

function source(column: string) {
  return {
    version: 'xl3-source-json/0.1',
    sources: {
      default: {
        headers: [column, 'Amount'],
        rows: [
          ['Alice', 10],
          ['Bob', 20],
        ],
      },
    },
  };
}

async function readRows(data: Uint8Array) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data as unknown as ExcelJS.Buffer);
  return workbook.worksheets.map((sheet) => ({
    name: sheet.name,
    rows: Array.from({ length: sheet.rowCount }, (_, i) => [
      sheet.getCell(i + 1, 1).value,
      sheet.getCell(i + 1, 2).value,
    ]),
  }));
}

describe('bare group keys that also name functions (#152)', () => {
  for (const target of ['sheet', 'file'] as const) {
    it.each(['ROUND', 'TODAY', 'SUM', 'constructor', 'toString', 'hasOwnProperty'])(
      `keeps both ${target} groups and their own rows for %s`,
      async (column) => {
        const template = await groupedTemplate(column, target);
        const preview = await previewJson(template, source(column));
        const files = await convertJson(template, source(column), { engine: 'js' });
        if (target === 'sheet') {
          expect(preview.files[0]!.sheets.map((sheet) => sheet.name)).toEqual(['Alice', 'Bob']);
          expect(files).toHaveLength(1);
          expect(await readRows(files[0]!.data)).toEqual([
            { name: 'Alice', rows: [['Alice', 10]] },
            { name: 'Bob', rows: [['Bob', 20]] },
          ]);
        } else {
          expect(preview.files.map((file) => file.filename)).toEqual(['Alice.xlsx', 'Bob.xlsx']);
          expect(files.map((file) => file.filename)).toEqual(['Alice.xlsx', 'Bob.xlsx']);
          for (const [i, name] of ['Alice', 'Bob'].entries()) {
            expect(await readRows(files[i]!.data)).toEqual([
              { name: 'Report', rows: [[name, (i + 1) * 10]] },
            ]);
          }
        }
      },
    );
  }

  it('keeps actual function calls distinct from bare keys and literals', () => {
    const evaluate = (expression: string, context: Record<string, unknown> = {}) =>
      evalCell(normalizeTemplate(`{{ ${expression} }}`, new Set()), context);
    expect(evaluate('ROUND(12.5, 0)', { ROUND: 'group' })).toBe(13);
    expect(
      evaluate('SUM([Amount])', { SUM: 'group', Rows: [{ Amount: 10 }, { Amount: 20 }] }),
    ).toBe(30);
    expect(evaluate('TODAY()', { TODAY: 'group' })).toBeInstanceOf(Date);
    expect(evaluate('TODAY', { TODAY: 'group' })).toBe('group');
    expect(evaluate('TRUE', { TRUE: 'group' })).toBe(true);
    expect(evaluate('FALSE', { FALSE: 'group' })).toBe(false);
    expect(evaluate('123', { '123': 'group' })).toBe(123);
    expect(() => evaluate('ROUND')).toThrow(/Unknown name/);
    expect(() => evaluate('constructor')).toThrow(/Unknown name/);
    expect(evaluate('constructor("text")')).not.toBeInstanceOf(String);
    expect(() => evaluate('hasOwnProperty("text")')).not.toThrow(TypeError);
  });

  it.each(['TRUE', 'FALSE', '123'])(
    'does not require a source header for the literal filename %s',
    async (literal) => {
      const workbook = new ExcelJS.Workbook();
      workbook.addWorksheet('__config__').addRow(['output_file_pattern', `{{ ${literal} }}.xlsx`]);
      workbook.addWorksheet('Report').getCell('A1').value = '{{ [Amount] }}';
      const files = await convertJson(
        (await workbook.xlsx.writeBuffer()) as ArrayBuffer,
        source('Customer'),
        { engine: 'js' },
      );
      expect(files.map((file) => file.filename)).toEqual([`${literal}.xlsx`]);
    },
  );

  for (const kind of ['xlsx', 'json'] as const) {
    for (const target of ['file', 'sheet'] as const) {
      it.each(target === 'file' ? ['report', 'report name'] : ['report'])(
        `${kind}: keeps a quoted ${target} name %j independent of source headers`,
        async (name) => {
          const workbook = new ExcelJS.Workbook();
          workbook
            .addWorksheet('__config__')
            .addRow([
              'output_file_pattern',
              target === 'file' ? `{{ "${name}" }}.xlsx` : 'out.xlsx',
            ]);
          workbook
            .addWorksheet(target === 'sheet' ? `{{ "${name}" }}` : 'Report')
            .getCell('A1').value = '{{ [Amount] }}';
          const template = (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
          const input = new ExcelJS.Workbook();
          input.addWorksheet('Raw').addRows([['Amount'], [10]]);
          const files =
            kind === 'xlsx'
              ? await convert(template, (await input.xlsx.writeBuffer()) as ArrayBuffer, {
                  engine: 'js',
                })
              : await convertJson(
                  template,
                  {
                    version: 'xl3-source-json/0.1',
                    sources: { default: { headers: ['Amount'], rows: [[10]] } },
                  },
                  { engine: 'js' },
                );
          expect(files.map((file) => file.filename)).toEqual([
            target === 'file' ? `${name}.xlsx` : 'out.xlsx',
          ]);
          expect(await readRows(files[0]!.data)).toEqual([
            { name: target === 'sheet' ? name : 'Report', rows: [[10, null]] },
          ]);
        },
      );
    }
  }
});

describe('bracketed file group column names (#180)', () => {
  it.each(['Customer Name', 'Customer-Name', 'R&D'])(
    'partitions %s into separate files with no row leakage',
    async (column) => {
      const template = await groupedTemplate(column, 'file', true);
      expect((await analyzeModel(template)).fileGroupKeys).toEqual([column]);
      const files = await convertJson(template, source(column), { engine: 'js' });
      expect(files.map((file) => file.filename)).toEqual(['Alice.xlsx', 'Bob.xlsx']);
      expect(await readRows(files[0]!.data)).toEqual([{ name: 'Report', rows: [['Alice', 10]] }]);
      expect(await readRows(files[1]!.data)).toEqual([{ name: 'Report', rows: [['Bob', 20]] }]);
    },
  );

  it('continues to distinguish a bare key from a compound pattern', async () => {
    expect((await analyzeModel(await groupedTemplate('Customer', 'file'))).fileGroupKeys).toEqual([
      'Customer',
    ]);
    const workbook = new ExcelJS.Workbook();
    workbook
      .addWorksheet('__config__')
      .addRow(['output_file_pattern', '{{ UPPER([Customer]) }}.xlsx']);
    workbook.addWorksheet('Report').getCell('A1').value = '{{ [Customer] }}';
    expect(
      (await analyzeModel((await workbook.xlsx.writeBuffer()) as ArrayBuffer)).fileGroupKeys,
    ).toEqual([]);
  });
});

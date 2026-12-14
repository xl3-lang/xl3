import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convert, convertJson, previewJson } from '../index.js';
import type { Xl3SourceJson } from '../types.js';

type SourceKind = 'xlsx' | 'json';

async function template(rows: string[][]): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('__config__').addRow(['source_sheet', 'Raw']);
  workbook.addWorksheet('__sources__').addRows([
    ['name', 'sheet'],
    ['S', 'S'],
  ]);
  workbook.addWorksheet('Report').addRows(rows);
  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

function source(empty = false): Xl3SourceJson {
  return {
    version: 'xl3-source-json/0.1',
    sources: {
      default: {
        headers: ['Key', 'ID'],
        rows: empty
          ? []
          : [
              ['a', 1],
              ['b', 2],
            ],
      },
      S: {
        headers: ['Key', 'Label'],
        rows: empty
          ? []
          : [
              ['a', 'first'],
              ['b', 'second'],
            ],
      },
    },
  };
}

async function convertSource(kind: SourceKind, templateBuffer: ArrayBuffer, input: Xl3SourceJson) {
  if (kind === 'json') return convertJson(templateBuffer, input, { engine: 'js' });
  const workbook = new ExcelJS.Workbook();
  for (const [name, data] of Object.entries(input.sources)) {
    workbook.addWorksheet(name === 'default' ? 'Raw' : name).addRows([data.headers, ...data.rows]);
  }
  return convert(templateBuffer, (await workbook.xlsx.writeBuffer()) as ArrayBuffer, {
    engine: 'js',
  });
}

async function outputSheet(kind: SourceKind, rows: string[][], input: Xl3SourceJson) {
  const [file] = await convertSource(kind, await template(rows), input);
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data as unknown as ExcelJS.Buffer);
  return output.getWorksheet('Report')!;
}

describe('conversion checks declared headers without a separate validation call (#189)', () => {
  const badReferences = [
    ['join primary', [['{{ @join S on default[Typo] = S[Key] }}'], ['{{ [ID] }}']]],
    ['join secondary', [['{{ @join S on default[Key] = S[Typo] }}'], ['{{ [ID] }}']]],
    ['filter equality', [['{{ @filter [Typo] = "a" }}'], ['{{ [ID] }}']]],
    ['filter inequality', [['{{ @filter [Typo] != "a" }}'], ['{{ [ID] }}']]],
    ['sort', [['{{ @sort [Typo] asc }}'], ['{{ [ID] }}']]],
    ['group', [['{{ @group [Typo] }}'], ['{{ [ID] }}']]],
    ['static-only directive', [['{{ @filter [Typo] = "a" }}'], ['{{ COUNT() }}']]],
    ['default aggregate', [['{{ SUM([Typo]) }}']]],
    ['named aggregate', [['{{ SUM(S[Typo]) }}']]],
    ['prototype aggregate', [['{{ COUNT(S[constructor]) }}']]],
    ['prototype lookup', [['{{ XLOOKUP("a", S[Key], S[toString], "fallback") }}']]],
    ['lookup key', [['{{ XLOOKUP("a", S[Typo], S[Label], "fallback") }}']]],
    ['lookup result', [['{{ XLOOKUP("a", S[Key], S[Typo], "fallback") }}']]],
  ] as const;

  for (const kind of ['xlsx', 'json'] as const) {
    for (const empty of [false, true]) {
      it.each(badReferences)(
        `${kind}, empty=${empty}: rejects an unknown %s column`,
        async (_name, rows) => {
          const buffer = await template(rows.map((row) => [...row]));
          await expect(convertSource(kind, buffer, source(empty))).rejects.toMatchObject({
            code: 'xl3/source/unknown-column',
          });
        },
      );
    }

    it(`${kind}: keeps valid empty-source aggregate and lookup results`, async () => {
      const sheet = await outputSheet(
        kind,
        [
          [
            '{{ SUM([ID]) }}',
            '{{ COUNT(S[Label]) }}',
            '{{ AVERAGE(S[Key]) }}',
            '{{ MIN(S[Key]) }}',
            '{{ MAX(S[Key]) }}',
            '{{ XLOOKUP("a", S[Key], S[Label], "fallback") }}',
          ],
        ],
        source(true),
      );
      expect([1, 2, 3, 4, 5, 6].map((column) => sheet.getCell(1, column).value)).toEqual([
        0,
        0,
        0,
        0,
        0,
        'fallback',
      ]);
    });

    it(`${kind}: accepts explicitly declared prototype-named columns`, async () => {
      const input = source();
      input.sources.S = {
        headers: ['constructor', 'toString'],
        rows: [
          ['a', 'first'],
          ['b', 'second'],
        ],
      };
      const sheet = await outputSheet(
        kind,
        [['{{ COUNT(S[constructor]) }}', '{{ XLOOKUP("b", S[constructor], S[toString]) }}']],
        input,
      );
      expect(sheet.getCell('A1').value).toBe(2);
      expect(sheet.getCell('B1').value).toBe('second');
    });

    it(`${kind}: keeps a valid join and directives`, async () => {
      const sheet = await outputSheet(
        kind,
        [
          ['{{ @join S on default[Key] = S[Key] }}'],
          ['{{ @filter [ID] > 0 }}'],
          ['{{ @sort [ID] desc }}'],
          ['{{ [ID] }}', '{{ S[Label] }}'],
        ],
        source(),
      );
      expect(
        [1, 2].map((row) => [sheet.getCell(row, 1).value, sheet.getCell(row, 2).value]),
      ).toEqual([
        [2, 'second'],
        [1, 'first'],
      ]);
    });

    for (const empty of [false, true]) {
      for (const name of ['default', 'S']) {
        it.each(['S[Amount', 'Prefix S[Amount'])(
          `${kind}, empty=${empty}, source=${name}: treats the entire %s header as one reference`,
          async (column) => {
            const input = source(empty);
            input.sources[name] = { headers: [column], rows: empty ? [] : [[10]] };
            const reference = name === 'default' ? `[${column}]` : `S[${column}]`;
            const rows = [[`{{ SUM(${reference}) }}`]];
            const sheet = await outputSheet(kind, rows, input);
            expect(sheet.getCell('A1').value).toBe(empty ? 0 : 10);

            // The whole name must still be checked, including for an empty
            // source. A real missing header is not hidden by opaque scanning.
            input.sources[name]!.headers = ['Other'];
            await expect(convertSource(kind, await template(rows), input)).rejects.toMatchObject({
              code: 'xl3/source/unknown-column',
              message: expect.stringContaining(
                `Column "${column}" does not exist in source "${name}"`,
              ),
            });
          },
        );
      }
    }
  }

  it('checks a named block against its own headers, not the default source', async () => {
    const input = source();
    input.sources.default!.headers.push('OnlyDefault');
    input.sources.default!.rows.forEach((row) => row.push('present'));
    const buffer = await template([
      ['{{ @source S }}'],
      ['{{ @sort [OnlyDefault] }}'],
      ['{{ [Label] }}'],
    ]);
    await expect(convertJson(buffer, input, { engine: 'js' })).rejects.toMatchObject({
      code: 'xl3/source/unknown-column',
      message: expect.stringContaining('source "S"'),
    });
  });

  it('does not turn references inside string literals into header requirements', async () => {
    const sheet = await outputSheet('json', [['{{ "[Typo]" }}', '{{ "S[Typo]" }}']], source());
    expect(sheet.getCell('A1').value).toBe('[Typo]');
    expect(sheet.getCell('B1').value).toBe('S[Typo]');
  });

  for (const kind of ['xlsx', 'json'] as const) {
    it.each(['default', 'S'])(
      `${kind}: preserves quotes inside an aggregate's %s column name`,
      async (name) => {
        const input = source();
        input.sources[name] = { headers: ['Say "Hi"'], rows: [[10]] };
        const reference = name === 'default' ? '[Say "Hi"]' : 'S[Say "Hi"]';
        const sheet = await outputSheet(kind, [[`{{ SUM(${reference}) }}`]], input);
        expect(sheet.getCell('A1').value).toBe(10);
      },
    );
  }

  it('retains the existing unknown-column error fragment with source context', async () => {
    await expect(
      convertJson(await template([['{{ SUM(S[Amout]) }}']]), source(), { engine: 'js' }),
    ).rejects.toMatchObject({
      code: 'xl3/source/unknown-column',
      message: expect.stringContaining('Column "Amout" does not exist'),
    });
  });

  it('keeps preview diagnostics available without making preview render validation mandatory', async () => {
    const buffer = await template([['{{ [Typo] }}']]);
    const preview = await previewJson(buffer, source());
    expect(preview.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'xl3w/parser/missing-column' })]),
    );
    await expect(convertJson(buffer, source(), { engine: 'js' })).rejects.toMatchObject({
      code: 'xl3/source/unknown-column',
    });
  });
});

// The check runs before rendering, so it cannot rely on the cell that
// evaluation would have failed in. It still names that cell, as the
// evaluation-time error did: a template can hold the typo in one cell of many.
describe('a missing column is reported with the cell that names it', () => {
  for (const kind of ['json', 'xlsx'] as const) {
    it.each([false, true])(`${kind} source, empty=%s`, async (empty) => {
      const rows = [
        ['{{ [Key] }}', 'Label'],
        ['{{ [ID] }}', '{{ [Missing] }}'],
      ];
      await expect(convertSource(kind, await template(rows), source(empty))).rejects.toMatchObject({
        code: 'xl3/source/unknown-column',
        message: 'Column "Missing" does not exist in source "default" (at sheet "Report" cell B2)',
      });
    });
  }

  it('names the first cell when several cells name the column', async () => {
    const rows = [['{{ S[Nope] }}'], ['{{ S[Nope] }}']];
    await expect(convertSource('json', await template(rows), source())).rejects.toMatchObject({
      message: 'Column "Nope" does not exist in source "S" (at sheet "Report" cell A1)',
    });
  });

  it('names no cell for a column that only a file name pattern requires', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('__config__').addRow(['output_file_pattern', '{{ [Region] }}.xlsx']);
    workbook.addWorksheet('Report').addRows([['{{ [Key] }}']]);
    await expect(
      convertJson(
        (await workbook.xlsx.writeBuffer()) as ArrayBuffer,
        {
          version: 'xl3-source-json/0.1',
          sources: { default: { headers: ['Key'], rows: [['a']] } },
        },
        { engine: 'js' },
      ),
    ).rejects.toMatchObject({
      code: 'xl3/source/unknown-column',
      message: 'Column "Region" does not exist in source "default"',
    });
  });
});

import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { convertJson } from '../index.js';

/**
 * #141: an `IF` / `IFS` condition took the first operator character as
 * its operator, so `[Amount] <> 10` was read as `[Amount] < (> 10)` and
 * every row took the same branch without an error. The comparison
 * operators are `=`, `!=`, `>`, `<`, `>=`, `<=` (plus the impl-only `==`);
 * any other run of operator characters is rejected, as `@filter` rejects
 * it (#132).
 */

async function render(
  expr: string,
  rows: unknown[][] = [
    [5, ''],
    [10, ''],
    [20, ''],
  ],
) {
  const template = new ExcelJS.Workbook();
  template.addWorksheet('Report').getCell('A1').value = `{{ ${expr} }}`;
  const [file] = await convertJson((await template.xlsx.writeBuffer()) as ArrayBuffer, {
    version: 'xl3-source-json/0.1',
    sources: { default: { headers: ['Amount', 'Label'], rows } },
  });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(file!.data.buffer as ArrayBuffer);
  const values: unknown[] = [];
  output.getWorksheet('Report')!.eachRow((row) => values.push(row.getCell(1).value));
  return values;
}

async function renderError(expr: string) {
  try {
    await render(expr);
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error(`${expr} rendered without an error`);
}

describe('#141 the comparison operators of a condition', () => {
  it.each([
    ['=', ['n', 'y', 'n']],
    ['==', ['n', 'y', 'n']],
    ['!=', ['y', 'n', 'y']],
    ['>', ['n', 'n', 'y']],
    ['<', ['y', 'n', 'n']],
    ['>=', ['n', 'y', 'y']],
    ['<=', ['y', 'y', 'n']],
  ])('%s works in IF, with and without spaces', async (op, expected) => {
    expect(await render(`IF([Amount] ${op} 10, "y", "n")`)).toEqual(expected);
    expect(await render(`IF([Amount]${op}10, "y", "n")`)).toEqual(expected);
  });

  it('works with a negative right operand', async () => {
    expect(await render('IF([Amount] >= -5, "y", "n")')).toEqual(['y', 'y', 'y']);
    expect(await render('IF([Amount]<-5, "y", "n")')).toEqual(['n', 'n', 'n']);
  });

  it.each([
    ['<>', '!='],
    ['=>', '>='],
    ['=<', '<='],
    ['><', undefined],
    ['!==', undefined],
    ['>==', undefined],
    ['!>', undefined],
  ])('%s is rejected in IF', async (op, hint) => {
    for (const expr of [`IF([Amount] ${op} 10, "y", "n")`, `IF([Amount]${op}10, "y", "n")`]) {
      const error = await renderError(expr);
      expect(error.code).toBe('xl3/eval/unsupported-syntax');
      expect(error.message).toContain(`Unsupported comparison operator "${op}"`);
      if (hint) expect(error.message).toContain(`write "${hint}"`);
    }
  });

  it('is rejected in IFS, in any condition', async () => {
    for (const expr of [
      'IFS([Amount] <> 10, "not ten", TRUE, "ten")',
      'IFS([Amount] = 5, "five", [Amount] => 10, "big")',
    ]) {
      expect((await renderError(expr)).code).toBe('xl3/eval/unsupported-syntax');
    }
    expect(await render('IFS([Amount] != 10, "not ten", TRUE, "ten")')).toEqual([
      'not ten',
      'ten',
      'not ten',
    ]);
  });

  it('is rejected inside parentheses around the condition', async () => {
    expect((await renderError('IF(([Amount] <> 10), "y", "n")')).code).toBe(
      'xl3/eval/unsupported-syntax',
    );
  });

  it('ignores operator characters in a string literal or a column name (#130)', async () => {
    expect(
      await render('IF([Label] = "<>", "y", "n")', [
        [1, '<>'],
        [2, '=>'],
      ]),
    ).toEqual(['y', 'n']);
    expect(await render('IF("a<>b" = [Label], "y", "n")', [[1, 'a<>b']])).toEqual(['y']);
  });
});

describe('#141 @filter uses the same operator set (#132)', () => {
  async function filtered(op: string) {
    const template = new ExcelJS.Workbook();
    const sheet = template.addWorksheet('Report');
    sheet.getCell('A1').value = `{{ @filter [Amount] ${op} 10 }}`;
    sheet.getCell('A2').value = '{{ [Amount] }}';
    const [file] = await convertJson((await template.xlsx.writeBuffer()) as ArrayBuffer, {
      version: 'xl3-source-json/0.1',
      sources: { default: { headers: ['Amount'], rows: [[5], [10], [20]] } },
    });
    const output = new ExcelJS.Workbook();
    await output.xlsx.load(file!.data.buffer as ArrayBuffer);
    const values: unknown[] = [];
    output.getWorksheet('Report')!.eachRow((row) => values.push(row.getCell(1).value));
    return values;
  }

  it.each(['=', '!=', '>', '<', '>=', '<='])('%s is accepted', async (op) => {
    await expect(filtered(op)).resolves.toBeDefined();
  });

  it.each(['<>', '=>', '=<', '><'])('%s is rejected', async (op) => {
    await expect(filtered(op)).rejects.toMatchObject({ code: 'xl3/directive/invalid-syntax' });
  });
});
